/* jslint node: true */
'use strict';

//  ENiGMA½
const Config = require('../config').get;
const Log = require('../logger').log;
const { Errors } = require('../enig_error');
const AtProtoOAuth = require('./oauth_client');
const { assetTypes, objectTypes, DefaultNsidPrefix, isFinal } = require('./const');
const { objectToFinal } = require('./shapes');

//  deps
const _ = require('lodash');
const crypto = require('crypto');
const fs = require('graceful-fs');
const paths = require('path');

//
//  The board's live objects, published from its own AT account (build spec
//  of the live object slice, §3): each entry in atProto.publishing.objects
//  becomes a record of its own, keyed by the name the sysop gives it,
//  naming a program (by its module's hash, and the record that publishes
//  it) and the program's input. A hub that runs live objects runs the
//  program, if its admin has vetted it, and shows what it computes.
//
//  The program is published as art is (assets.js, an entry with "program"
//  and "source"); an object names it by its module's path, which is hashed
//  here, or by { sha256, did } for a program another account publishes.
//
//  Everything here is public, the input too: a place name or coordinates
//  given to a weather program, say, is there for anyone to read.
//  Objects taken off the list are deleted.
//

exports.objects = objects;
exports.buildObject = buildObject;
exports.publishObjects = publishObjects;
exports.MaxInputBytes = 1024;
exports.MaxMobBytes = 4096;
exports.MinInterval = 60;
exports.MaxInterval = 24 * 60 * 60;
exports.objectFiles = objectFiles;

const GlbMediaType = 'model/gltf-binary';

const RkeyRe = /^[A-Za-z0-9._~-]{1,64}$/;
const DidRe = /^did:[a-z]+:[a-zA-Z0-9._:%-]{1,200}$/;
const Sha256Re = /^[0-9a-f]{64}$/;
//  where an object's program may run (its record's "run")
const RunPlaces = ['own', 'hub'];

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

function nsidPrefix(config) {
    return _.get(config, 'atProto.publishing.nsidPrefix', DefaultNsidPrefix);
}

//  |value| trimmed and cut to |max| characters (code points, which never
//  outnumber what a person sees as characters, so it fits the Lexicons'
//  grapheme limits); undefined when empty
const text = (value, max) =>
    _.isString(value) && value.trim()
        ? Array.from(value.trim()).slice(0, max).join('')
        : undefined;

//
//  The objects the sysop lists, normalized: { name, title, program: { path }
//  or { sha256, did }, input, interval (null for none), look }. Calls back with { objects,
//  refused: [ { entry, reason } ] }; a program named by its path is read
//  and hashed here.
//
function objects(config, cb) {
    const entries = _.castArray(_.get(config, 'atProto.publishing.objects', []));
    const out = [];
    const refused = [];
    const seen = new Set();
    const refuse = (entry, reason) => {
        Log.warn(
            { entry, reason },
            'atProto.publishing.objects: an entry cannot be published; left out'
        );
        refused.push({ entry, reason });
    };
    const next = i => {
        if (i >= entries.length) {
            return cb({ objects: out, refused });
        }
        const e = entries[i];
        const label = (_.isPlainObject(e) && text(e.name, 64)) || `entry ${i + 1}`;
        if (!_.isPlainObject(e)) {
            refuse(
                label,
                'it is not an object: give "name", "title", "program" and "input"'
            );
            return next(i + 1);
        }
        const name = text(e.name, 100);
        if (!name || !RkeyRe.test(name)) {
            refuse(
                label,
                'its "name" is its key: 1 to 64 letters, digits, ".", "_", "~" or "-"'
            );
            return next(i + 1);
        }
        if (seen.has(name)) {
            refuse(label, 'another object has the same "name"');
            return next(i + 1);
        }
        const input = undefined === e.input ? {} : e.input;
        if (!_.isPlainObject(input)) {
            refuse(
                label,
                'its "input" is an object, as its program expects: { "name": "Berlin" }, say'
            );
            return next(i + 1);
        }
        if (Buffer.byteLength(JSON.stringify(input)) > exports.MaxInputBytes) {
            refuse(
                label,
                `its "input" is more than ${exports.MaxInputBytes} bytes as JSON`
            );
            return next(i + 1);
        }
        //  every ten minutes unless it says; within a minute and a day; or
        //  "none", for an object that runs only when someone uses it (the
        //  hub's build_object_actions.md §2)
        const interval =
            'none' === e.interval
                ? null
                : _.isInteger(e.interval)
                  ? Math.min(
                        Math.max(e.interval, exports.MinInterval),
                        exports.MaxInterval
                    )
                  : 600;
        //  how it is drawn: a badge, or "grid", a board drawn from its
        //  values, for a type that has one, as chess (§6.3)
        const look = 'grid' === e.look ? 'grid' : 'badge';
        //  a mob, an object that moves (the hub's build_mobs.md §2): its
        //  home place, the places it may roam, its line in a room and its
        //  description, and who may look after it. The hub checks the rest
        const mob = e.mob;
        if (undefined !== mob) {
            if (
                !_.isPlainObject(mob) ||
                !_.isString(mob.home) ||
                !_.isString(mob.short) ||
                Buffer.byteLength(JSON.stringify(mob)) > exports.MaxMobBytes
            ) {
                refuse(
                    label,
                    `its "mob" is { "home": PLACE, "short": "A small robot dog is here.", "long": …, "roams": [ … ] }, at most ${exports.MaxMobBytes} bytes`
                );
                return next(i + 1);
            }
        }
        //  who may use each of its actions, by name, as sets of people, in
        //  place of its program's level (the hub's build_groups.md stage 3)
        let who = undefined;
        if (undefined !== e.who) {
            const given = _.isPlainObject(e.who) ? Object.entries(e.who) : null;
            const checked =
                given && given.length <= 20
                    ? given.map(([action, sets]) => [
                          /^[a-z][a-z0-9-]{0,23}$/.test(action) ? action : null,
                          setsOf(sets),
                      ])
                    : null;
            if (!checked || checked.some(([action, sets]) => !action || !sets)) {
                refuse(
                    label,
                    'its "who" is { "ACTION": [ sets of people ] }: who may use each action, up to 10 sets each'
                );
                return next(i + 1);
            }
            who = Object.fromEntries(checked);
        }
        //  where its program may run, in order (the hub's
        //  build_board_manifest.md decision 10): "own", the board's own
        //  compute (a node), and "hub"; none given is the hub
        const run = e.run;
        if (
            undefined !== run &&
            (!Array.isArray(run) ||
                !run.length ||
                run.length > 2 ||
                !run.every(p => RunPlaces.includes(p)) ||
                new Set(run).size !== run.length)
        ) {
            refuse(
                label,
                'its "run" is where its program may run, in order: [ "own", "hub" ], [ "own" ] or [ "hub" ]'
            );
            return next(i + 1);
        }
        //  its own model (a mob's look, the hub's build_avatars.md), a path
        //  to a .glb read as it publishes, and its credit as its licence asks
        if (undefined !== e.model && !text(e.model, 4096)) {
            refuse(label, 'its "model" is a path to a binary glTF (.glb) file');
            return next(i + 1);
        }
        let modelCredit = undefined;
        if (undefined !== e.modelCredit) {
            modelCredit = require('./places').creditOf(e.modelCredit);
            if (!modelCredit) {
                refuse(
                    label,
                    'its "modelCredit" is { "text": "Botdog by Ana", "url": "https://...", "licence": "CC-BY-3.0", "licenceUrl": "https://..." }: the text needed, the links https'
                );
                return next(i + 1);
            }
            if (undefined === e.model) {
                refuse(label, 'it has a "modelCredit" but no "model"');
                return next(i + 1);
            }
        }
        //  how tall its model is drawn, in metres, whatever its file says
        //  (the hub's H46): 0.1 to 10, only with a model
        if (
            undefined !== e.height &&
            (undefined === e.model ||
                !_.isFinite(e.height) ||
                e.height < 0.1 ||
                e.height > 10)
        ) {
            refuse(
                label,
                undefined === e.model
                    ? 'it has a "height" but no "model"'
                    : 'its "height" is how tall its model is drawn, in metres: 0.1 to 10'
            );
            return next(i + 1);
        }
        //  its lighter model for 3D Low, made by its maker, and its own
        //  credit where it isn't the model's: only with a model
        if (
            undefined !== e.modelLow &&
            (!text(e.modelLow, 4096) || undefined === e.model)
        ) {
            refuse(
                label,
                undefined === e.model
                    ? 'it has a "modelLow" but no "model"'
                    : 'its "modelLow" is a path to a binary glTF (.glb) file'
            );
            return next(i + 1);
        }
        let modelLowCredit = undefined;
        if (undefined !== e.modelLowCredit) {
            modelLowCredit = require('./places').creditOf(e.modelLowCredit);
            if (!modelLowCredit || undefined === e.modelLow) {
                refuse(
                    label,
                    modelLowCredit
                        ? 'it has a "modelLowCredit" but no "modelLow"'
                        : 'its "modelLowCredit" is { "text": "Botdog by Ana", "url": "https://...", "licence": "CC-BY-3.0", "licenceUrl": "https://..." }: the text needed, the links https'
                );
                return next(i + 1);
            }
        }
        const keep = program => {
            seen.add(name);
            out.push({
                name,
                title: text(e.title, 60) || name,
                program,
                input,
                interval,
                look,
                ...(undefined === mob ? {} : { mob }),
                ...(undefined === who ? {} : { who }),
                ...(undefined === run ? {} : { run }),
                ...(undefined === e.model ? {} : { modelPath: text(e.model, 4096) }),
                ...(undefined === modelCredit ? {} : { modelCredit }),
                ...(undefined === e.height
                    ? {}
                    : { heightCm: Math.round(e.height * 100) }),
                ...(undefined === e.modelLow
                    ? {}
                    : { modelLowPath: text(e.modelLow, 4096) }),
                ...(undefined === modelLowCredit ? {} : { modelLowCredit }),
            });
            return next(i + 1);
        };
        const program = e.program;
        if (_.isPlainObject(program)) {
            const sha256 = text(program.sha256, 64);
            const did = text(program.did, 260);
            if (!sha256 || !Sha256Re.test(sha256) || (did && !DidRe.test(did))) {
                refuse(
                    label,
                    'its "program" is a path to the module, or { "sha256": …, "did": … }'
                );
                return next(i + 1);
            }
            return keep({ sha256, did });
        }
        const path = text(program, 1024);
        if (!path) {
            refuse(label, 'it names no "program": give the path to its module (.wasm)');
            return next(i + 1);
        }
        const full = paths.isAbsolute(path)
            ? path
            : paths.join(__dirname, '../../', path);
        return fs.readFile(full, (err, body) => {
            if (err) {
                refuse(label, `its program, ${path}, can't be read`);
                return next(i + 1);
            }
            return keep({
                sha256: crypto.createHash('sha256').update(body).digest('hex'),
            });
        });
    };
    return next(0);
}

//  An object's own model, and its lighter one, read and checked (as a
//  room's: places.js roomFiles()): cb({ model, modelLow, problems,
//  lowProblems }), each file as assets.js reads it; a lighter model with a
//  problem left out, the object published with its model all the same
function objectFiles(o, config, cb) {
    const out = { problems: [] };
    if (!o.modelPath) {
        return setImmediate(() => cb(out));
    }
    const Assets = require('./assets');
    const read = (path, what, done) =>
        Assets.readFile(
            path,
            'model',
            GlbMediaType,
            Assets.modelMaxBytes(config),
            (problem, file) => {
                const reason = problem
                    ? problem.missing
                        ? `its ${what} ${problem.missing} isn't there`
                        : problem.reason
                    : Assets.glbProblem(file.body);
                return done(reason, file);
            }
        );
    return read(o.modelPath, 'model', (reason, file) => {
        if (reason) {
            out.problems.push(reason);
            return cb(out);
        }
        out.model = file;
        if (!o.modelLowPath) {
            return cb(out);
        }
        return read(o.modelLowPath, 'lighter model', (lowReason, low) => {
            if (lowReason) {
                out.lowProblems = [lowReason];
            } else {
                out.modelLow = low;
            }
            return cb(out);
        });
    });
}

//  An object's record, for the board's account |did|, with its own model
//  (objectFiles()) when it has one
function buildObject(o, did, config = Config(), now = new Date(), files = {}) {
    const prefix = nsidPrefix(config);
    const sha256 = o.program.sha256;
    const record = {
        $type: objectTypes(prefix).object,
        title: o.title,
        program: {
            sha256,
            uri: `at://${o.program.did || did}/${assetTypes(prefix).item}/${sha256}`,
        },
        input: o.input,
        ...(null === o.interval ? {} : { interval: o.interval }),
        look: { kind: o.look || 'badge' },
        ...(o.mob ? { mob: o.mob } : {}),
        ...(o.who ? { who: o.who } : {}),
        ...(o.run ? { run: o.run } : {}),
        ...(files.model
            ? {
                  model: {
                      sha256: files.model.sha256,
                      size: files.model.size,
                      mediaType: files.model.mediaType,
                  },
                  ...(o.modelCredit ? { modelCredit: o.modelCredit } : {}),
                  ...(o.heightCm ? { heightCm: o.heightCm } : {}),
                  ...(files.modelLow
                      ? {
                            modelLow: {
                                sha256: files.modelLow.sha256,
                                size: files.modelLow.size,
                                mediaType: files.modelLow.mediaType,
                            },
                            ...(o.modelLowCredit
                                ? { modelLowCredit: o.modelLowCredit }
                                : {}),
                        }
                      : {}),
              }
            : {}),
        createdAt: now.toISOString(),
    };
    return isFinal(prefix) ? objectToFinal(record) : record;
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
//  Publish the objects: write what is new or changed, delete what was taken
//  off the list. Calls back with (err, { added, changed, kept, removed,
//  refused }). Needs the account to allow the object record type: one
//  connected before it was asked for is connected again first.
//
function publishObjects(cb) {
    const config = Config();
    const Publishing = require('./publishing');
    const Assets = require('./assets');
    const account = Publishing.getBoardAccount();
    if (!account) {
        return setImmediate(() =>
            cb(Errors.DoesNotExist('No board account is connected'))
        );
    }
    const collection = objectTypes(nsidPrefix(config)).object;
    if ((Publishing.missingPermissions(config) || []).includes(`repo:${collection}`)) {
        return setImmediate(() =>
            cb(
                Errors.AccessDenied(
                    "The board account doesn't allow publishing live objects yet: connect it again from the board account menu"
                )
            )
        );
    }
    return objects(config, wanted => {
        const result = {
            added: [],
            changed: [],
            kept: [],
            removed: [],
            refused: wanted.refused,
            //  the objects' own models, for the manifest
            files: [],
        };
        Assets.listAll(account.did, collection, (err, existing) => {
            if (err) {
                return cb(err);
            }
            const have = new Map(existing.map(r => [r.rkey, r]));
            const listed = new Set(wanted.objects.map(o => o.name));
            series(
                wanted.objects,
                (o, next) =>
                    objectFiles(o, config, files => {
                        if (files.problems.length) {
                            const reason = files.problems.join('; ');
                            Log.warn(
                                { entry: o.name, reason },
                                "atProto.publishing.objects: an object's own model cannot be published; the object is, without it"
                            );
                            result.refused.push({ entry: o.name, reason });
                        }
                        if (files.lowProblems) {
                            const reason = files.lowProblems.join('; ');
                            Log.warn(
                                { entry: o.name, reason },
                                "atProto.publishing.objects: an object's lighter model cannot be published; the object is, without it"
                            );
                            result.refused.push({ entry: o.name, reason });
                        }
                        for (const f of [files.model, files.modelLow]) {
                            if (f) {
                                result.files.push({
                                    sha256: f.sha256,
                                    size: f.size,
                                    kind: 'model',
                                    mediaType: f.mediaType,
                                    for: `at://${account.did}/${collection}/${o.name}`,
                                    path: f.path,
                                });
                            }
                        }
                        const record = buildObject(
                            o,
                            account.did,
                            config,
                            new Date(),
                            files
                        );
                        const published = have.get(o.name);
                        if (published && same(published, record)) {
                            result.kept.push(o.name);
                            return next(null);
                        }
                        return AtProtoOAuth.boardRequest(
                            account.did,
                            'POST',
                            'com.atproto.repo.putRecord',
                            { repo: account.did, collection, rkey: o.name, record },
                            err => {
                                if (!err) {
                                    (published ? result.changed : result.added).push(
                                        o.name
                                    );
                                }
                                return next(err);
                            }
                        );
                    }),
                err => {
                    if (err) {
                        return cb(err);
                    }
                    series(
                        existing.filter(r => !listed.has(r.rkey)),
                        (r, next) =>
                            AtProtoOAuth.boardRequest(
                                account.did,
                                'POST',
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
                                    refused: result.refused.length,
                                },
                                'Board live objects published'
                            );
                            return cb(null, result);
                        }
                    );
                }
            );
        });
    });
}
