/* jslint node: true */
'use strict';

//  ENiGMA½
const Config = require('../config').get;
const Log = require('../logger').log;
const { Errors } = require('../enig_error');
const AtProtoOAuth = require('./oauth_client');
const { assetTypes, DefaultNsidPrefix, isFinal } = require('./const');
const Splash = require('./splash');

//  deps
const _ = require('lodash');
const crypto = require('crypto');
const fs = require('graceful-fs');
const paths = require('path');

//
//  The board's art, published from its own AT account as asset records
//  (assets spec §3, §4.3): each piece in atProto.publishing.assets, its
//  ANSI file named by hash, and a catalogue of them. The board serves the
//  files itself, listed in its manifest (manifest.js); a hub fetches them
//  from it and keeps a copy, so the art stays available while the board
//  is offline, then cleans, draws and credits each piece itself. With
//  atProto.publishing.blobs on, the files are uploaded to the account's
//  host as blobs too.
//
//  Each record is keyed by its file's SHA-256, so unchanged art is never
//  written again; pieces taken off the list are deleted, the last of them
//  too. Everything here is public, and the art must be the board's to
//  share: each piece says its licence.
//
//  A piece may be a 3D model instead (3D slice build spec §3): a binary
//  glTF file (.glb) and the PNG picture that stands for it where a model
//  can't be shown. Both are uploaded, and the one record, keyed by the
//  model's SHA-256, has two versions: the model, then its picture. Only a
//  file's header is checked here, and its size: the hub checks the rest.
//  A listed model that can't be read just now (its file half copied, say)
//  doesn't take down what was published: see publishAssets().
//
//  A piece may also be a program, for live objects (build spec of the live
//  object slice, §3): a WebAssembly module (.wasm), its source, and a
//  manifest saying the sites it reaches, the values it sets and the credit
//  its data needs. Its record, keyed by the module's SHA-256, has two
//  versions, the module then its source, and the manifest beside them. A
//  program must say its licence, and may be copied and remixed when that
//  licence is an open one. Like a model, a listed program that can't be
//  read just now holds back deletions.
//
//  A piece may also be a value type of the board's own (the hub's
//  build_board_types.md): a small JSON file giving its version, category
//  and fields, published as an asset of kind "type" keyed by the file's
//  SHA-256, so a changed type is a new record and objects keep the version
//  they name. A program's manifest names one by its file, { "type": path },
//  and is published naming its address. A listed type that can't be read
//  just now holds back deletions, as a program does: deleting one
//  withdraws it from the hubs.
//

exports.pieces = pieces;
exports.listed = listed;
exports.buildItem = buildItem;
exports.buildModelItem = buildModelItem;
exports.buildProgramItem = buildProgramItem;
exports.buildTypeItem = buildTypeItem;
exports.typeProblem = typeProblem;
exports.publishAssets = publishAssets;
exports.listAll = listAll;
exports.DefaultModelMaxBytes = 8 * 1024 * 1024;
//  a room's model is checked and read as a piece's is (places.js)
exports.readFile = (...args) => readFile(...args);
exports.glbProblem = body => glbProblem(body);
exports.modelMaxBytes = config => modelMaxBytes(config);
//  a model's preview picture: what hubs take
exports.PreviewMaxBytes = 2 * 1024 * 1024;
exports.PreviewMaxPixels = 2048;
exports.ProgramMaxBytes = 1024 * 1024;
exports.SourceMaxBytes = 256 * 1024;
exports.TypeMaxBytes = 16 * 1024;

const GlbMediaType = 'model/gltf-binary';
const PngMediaType = 'image/png';
const WasmMediaType = 'application/wasm';
const SourceMediaType = 'text/plain';
const JsonMediaType = 'application/json';
//  a type's fields, as the hub takes them (build_board_types.md §2)
const TypeFieldRe = /^[a-z][A-Za-z0-9]{0,31}$/;
const TypeKinds = ['number', 'text', 'choice', 'boolean', 'time'];
const TypeMaxFields = 16;
//  a program's source: at most this many files, each a plain file name
exports.SourceMaxFiles = 7;
const SourceNameRe = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const WasmSignature = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
//  licences under which anyone may copy and remix a program
const OpenLicences = [
    'MIT',
    'BSD-2-Clause',
    'BSD-3-Clause',
    'Apache-2.0',
    'ISC',
    'MPL-2.0',
    'GPL-3.0-only',
    'GPL-3.0-or-later',
    'LGPL-3.0-only',
    'AGPL-3.0-only',
    'CC0-1.0',
    'Unlicense',
];
const HostRe = /^(?=.{1,200}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const PngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MB = 1024 * 1024;

//  for pieces that don't give one
const DefaultLicence = {
    id: 'custom',
    text: "Shown with the board's consent. Ask the board before any other use.",
};
const Ratings = ['general', 'mature', 'adult'];
const RkeyRe = /^[0-9a-f]{64}$/;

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
//  The pieces the sysop lists, normalized: { art, name, description,
//  licence, rating, themes, credit }, each naming its art by name or path;
//  a model has { model, image }, both paths, in place of |art|, and a
//  program { program, source, manifest }. Entries that can't be published
//  as written are left out, with a warning.
//
function pieces(config = Config()) {
    return listed(config).pieces;
}

//  What an entry names, for messages about it
const entryLabel = (piece, i) =>
    (_.isPlainObject(piece) &&
        (text(piece.name, 80) ||
            text(piece.model, 1024) ||
            text(piece.program, 1024) ||
            text(piece.type, 1024) ||
            text(piece.art, 1024))) ||
    `entry ${i + 1}`;

//
//  As pieces(), with the entries that can't be published as written:
//  { pieces, refused: [ { entry, reason } ], modelsRefused }, the last
//  counting those of |refused| that are models, or meant as one.
//
function listed(config) {
    const entries = _.castArray(_.get(config, 'atProto.publishing.assets', []));
    const out = [];
    const refused = [];
    let modelsRefused = 0;
    entries.forEach((entry, i) => {
        const piece = _.isString(entry) ? { art: entry } : entry;
        const isModel = _.isPlainObject(piece) && !!text(piece.model, 1024);
        const isProgram = _.isPlainObject(piece) && !!text(piece.program, 1024);
        const isType = _.isPlainObject(piece) && !!text(piece.type, 1024);
        const refuse = reason => {
            Log.warn(
                { index: i, reason },
                'atProto.publishing.assets: an entry cannot be published; left out'
            );
            refused.push({ entry: entryLabel(piece, i), reason });
            if (
                _.isPlainObject(piece) &&
                (piece.model || piece.image || piece.program || piece.type)
            ) {
                modelsRefused += 1;
            }
        };
        if (
            !_.isPlainObject(piece) ||
            (!isModel && !isProgram && !isType && !text(piece.art, 1024))
        ) {
            return refuse(
                'it names no art, no model, no program and no type: give "art", or "model" and "image", or "program" and "source", or "type"'
            );
        }
        if (isType && (isModel || isProgram || text(piece.art, 1024))) {
            return refuse(
                'it names a type and art, a model or a program: an entry is one of them, so list them apart'
            );
        }
        if (isProgram && (isModel || text(piece.art, 1024))) {
            return refuse(
                'it names a program and art or a model: an entry is one of them, so list them apart'
            );
        }
        let manifest = null;
        let names = [];
        if (isProgram) {
            const sources = _.castArray(piece.source || []);
            if (!sources.length || !sources.every(path => text(path, 1024))) {
                return refuse(
                    'a program is published with its source: give "source", its path, or a list of the paths of its files'
                );
            }
            if (sources.length > exports.SourceMaxFiles) {
                return refuse(
                    `its source is ${sources.length} files: at most ${exports.SourceMaxFiles} are published`
                );
            }
            names = sources.map(path => paths.basename(path.trim()));
            const bad = names.find(name => !SourceNameRe.test(name));
            if (bad) {
                return refuse(
                    `its source file ${bad} has a name hubs don't take: letters, digits, ".", "_" and "-", not starting with a dot`
                );
            }
            if (_.uniq(names).length !== names.length) {
                return refuse(
                    'two of its source files have the same name: each is published by its name, so give them different ones'
                );
            }
            if (!_.isPlainObject(piece.licence) || !text(piece.licence.id, 64)) {
                return refuse(
                    'a program says its licence: give "licence": { "id": "BSD-2-Clause", say }'
                );
            }
            manifest = programManifest(piece.manifest, names);
            if (_.isString(manifest)) {
                return refuse(manifest);
            }
        }
        if (isModel && text(piece.art, 1024)) {
            return refuse(
                'it names both art and a model: an entry is one or the other, so list them as two'
            );
        }
        if (isModel && !text(piece.image, 1024)) {
            return refuse(
                'a model needs a preview picture: give "image", the path to a PNG'
            );
        }
        if (undefined !== piece.rating && !Ratings.includes(piece.rating)) {
            return refuse(
                `its "rating" is "${piece.rating}"; it must be one of ${Ratings.join(', ')}`
            );
        }
        const licenceUrl = _.isPlainObject(piece.licence)
            ? text(piece.licence.url, 512)
            : undefined;
        if (licenceUrl && !/^https:\/\/[^\s"'<>]+$/.test(licenceUrl)) {
            return refuse('its licence\'s "url" must be an https:// address');
        }
        const licence = _.isPlainObject(piece.licence)
            ? _.pickBy(
                  {
                      id: text(piece.licence.id, 64),
                      url: text(piece.licence.url, 512),
                      text: text(piece.licence.text, 500),
                  },
                  _.identity
              )
            : null;
        const rating = piece.rating || 'general';
        out.push({
            ...(isType
                ? {
                      type: piece.type.trim(),
                      //  the version it follows: that version's file
                      ...(text(piece.follows, 1024)
                          ? { follows: text(piece.follows, 1024) }
                          : {}),
                  }
                : isProgram
                  ? {
                        program: piece.program.trim(),
                        sources: _.castArray(piece.source).map(path => path.trim()),
                        manifest,
                    }
                  : isModel
                    ? { model: piece.model.trim(), image: piece.image.trim() }
                    : { art: piece.art.trim() }),
            name: text(piece.name, 80),
            description: text(piece.description, 300),
            licence: licence && licence.id ? licence : DefaultLicence,
            rating,
            themes: _.castArray(piece.themes || [])
                .map(t => text(t, 32))
                .filter(Boolean)
                .slice(0, 10),
            credit: _.isPlainObject(piece.credit)
                ? _.pickBy(
                      {
                          author: text(piece.credit.author, 80),
                          group: text(piece.credit.group, 80),
                          note: text(piece.credit.note, 200),
                      },
                      _.identity
                  )
                : {},
        });
    });
    return { pieces: out, refused, modelsRefused };
}

//  A program's actions (the hub's build_object_actions.md §2): what people
//  may do with its objects, each { name, label, args, who, confirm, say }, or
//  why not. The hub checks them again, and what each request carries
const ActionNameRe = /^[a-z][a-z0-9-]{0,23}$/;
const ArgNameRe = /^[a-zA-Z][a-zA-Z0-9]{0,23}$/;
const ChoiceRe = /^[a-z0-9][a-z0-9-]{0,23}$/;
const Whos = ['anyone', 'here', 'near', 'owner'];
function programActions(actions) {
    const why =
        'its manifest\'s "actions" are at most 16, each { "name": "add", "label": "Add one", "who": "near", "args": { "amount": { "kind": "number", "min": -100, "max": 100 } } }';
    if (undefined === actions) {
        return [];
    }
    if (!Array.isArray(actions) || actions.length > 16) {
        return why;
    }
    const out = [];
    for (const a of actions) {
        if (
            !_.isPlainObject(a) ||
            !_.isString(a.name) ||
            !ActionNameRe.test(a.name) ||
            out.some(o => o.name === a.name) ||
            !Whos.includes(a.who)
        ) {
            return `${why}; a name is lower case, and "who" is anyone, here, near or owner`;
        }
        const args = undefined === a.args ? {} : a.args;
        if (!_.isPlainObject(args) || Object.keys(args).length > 8) {
            return `${why}; at most 8 arguments`;
        }
        for (const [name, spec] of Object.entries(args)) {
            const ok =
                ArgNameRe.test(name) &&
                _.isPlainObject(spec) &&
                (('number' === spec.kind &&
                    Number.isFinite(spec.min) &&
                    Number.isFinite(spec.max) &&
                    spec.min <= spec.max &&
                    Math.abs(spec.min) <= 1e15 &&
                    Math.abs(spec.max) <= 1e15) ||
                    ('text' === spec.kind &&
                        Number.isInteger(spec.maxLength) &&
                        spec.maxLength >= 1 &&
                        spec.maxLength <= 200) ||
                    ('choice' === spec.kind &&
                        Array.isArray(spec.of) &&
                        spec.of.length >= 1 &&
                        spec.of.length <= 16 &&
                        spec.of.every(w => _.isString(w) && ChoiceRe.test(w)) &&
                        _.uniq(spec.of).length === spec.of.length) ||
                    'boolean' === spec.kind);
            if (!ok) {
                return `the "${String(name).slice(0, 24)}" of action "${a.name}" is a "number" (with "min" and "max"), "text" (with a "maxLength" up to 200), "choice" (with "of": words) or "boolean"`;
            }
        }
        //  its line, said when it's done, names only who did it, the object
        //  and its own arguments: "{by} moves {move}"
        const unknown = [...String(text(a.say, 120) || '').matchAll(/\{([^{}]*)\}/g)]
            .map(m => m[1])
            .find(w => 'by' !== w && 'object' !== w && !_.has(args, w));
        if (undefined !== unknown) {
            return `the "say" of action "${a.name}" names {by}, {object} or its own arguments, not {${String(unknown).slice(0, 24)}}`;
        }
        out.push(
            _.pickBy(
                {
                    name: a.name,
                    label: text(a.label, 40),
                    args: Object.keys(args).length ? args : undefined,
                    who: a.who,
                    confirm: text(a.confirm, 80),
                    say: text(a.say, 120),
                },
                v => undefined !== v && '' !== v
            )
        );
    }
    return out;
}

//  A program's manifest, checked: { fetch, values, moreValues, credit,
//  actions }, or why not. moreValues: up to three other shared types it
//  sets, each under its type's name (the hub's build_value_types.md §2.2)
//  |names|: its source's file names, one of which a build starts from
function programManifest(m, names = []) {
    if (!_.isPlainObject(m)) {
        return 'a program has a "manifest": { "fetch": [ sites ], "values": "weather" }';
    }
    const fetch = _.castArray(m.fetch || []);
    if (
        fetch.length > 8 ||
        fetch.some(h => !_.isString(h) || !HostRe.test(h.toLowerCase()))
    ) {
        return 'its manifest\'s "fetch" lists at most 8 sites, by host name only: [ "api.open-meteo.com" ]';
    }
    //  a shared type by its name, or the board's own by its file (or its
    //  address, as published)
    let values;
    if (_.isPlainObject(m.values)) {
        const path = text(m.values.type, 1024);
        if (!path) {
            return 'its manifest\'s "values" names a type of the board\'s own by its file: { "type": "programs/fishing/fishing.type.json" }';
        }
        values = { type: path };
    } else if (_.isString(m.values) && TypeAddressRe.test(m.values)) {
        values = m.values;
    } else {
        values = text(m.values, 32);
    }
    if (!values) {
        return 'its manifest names the "values" it sets: a shared type ("weather", say), or a type of the board\'s own, { "type": its file }';
    }
    //  each a shared type's name, or the board's own type by its file (or
    //  its address), as "values" is
    const given = undefined === m.moreValues ? [] : m.moreValues;
    const more = Array.isArray(given)
        ? given.map(t =>
              _.isPlainObject(t) && text(t.type, 1024)
                  ? { type: text(t.type, 1024) }
                  : _.isString(t) && TypeAddressRe.test(t)
                    ? t
                    : text(t, 32) === t
                      ? t
                      : null
          )
        : null;
    const key = t => (_.isPlainObject(t) ? `type:${t.type}` : t);
    if (
        !more ||
        more.length > 3 ||
        more.some(t => !t || _.isEqual(t, values)) ||
        _.uniq(more.map(key)).length !== more.length
    ) {
        return 'the "moreValues" in its manifest lists at most 3 other types, each once: shared ones by name, [ "counter" ], or the board\'s own by file, { "type": path }';
    }
    const credit = [];
    for (const c of _.castArray(m.credit || []).slice(0, 3)) {
        const t = _.isPlainObject(c) && text(c.text, 80);
        const url = _.isPlainObject(c) && text(c.url, 512);
        if (!t || !url || !/^https:\/\/[^\s"'<>]+$/.test(url)) {
            return 'each of its manifest\'s "credit" has a "text" and an https "url"';
        }
        credit.push({ text: t, url });
    }
    const build = programBuild(m.build, names);
    if (_.isString(build)) {
        return build;
    }
    const actions = programActions(m.actions);
    if (_.isString(actions)) {
        return actions;
    }
    return {
        fetch: _.uniq(fetch.map(h => h.toLowerCase())),
        values,
        ...(more.length ? { moreValues: more } : {}),
        ...(credit.length ? { credit } : {}),
        ...(actions.length ? { actions } : {}),
        ...(build ? { build } : {}),
    };
}

//  A board type's address, as a manifest is published naming it
const TypeAddressRe =
    /^at:\/\/did:[a-z]+:[a-zA-Z0-9._:%-]{1,200}\/[a-zA-Z0-9.-]{1,200}\.asset\.item\/[0-9a-f]{64}$/;

//
//  Why a type's file (|body|) isn't one the hub would take, in brief: the
//  hub checks every rule (its build_board_types.md §2); this catches what
//  a sysop most likely got wrong. Null when it looks right.
//
function typeProblem(body) {
    let v;
    try {
        v = JSON.parse(body.toString('utf8'));
    } catch (e) {
        return `the type is not JSON: ${e.message}`;
    }
    if (!_.isPlainObject(v)) {
        return 'the type is a JSON object: { "version": 1, "category": "game", "fields": [ ... ] }';
    }
    if (!Number.isInteger(v.version) || v.version < 1 || v.version > 1000000) {
        return 'the type\'s "version" is a whole number, 1 to 1000000';
    }
    if (!_.isString(v.category) || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(v.category)) {
        return 'the type\'s "category" is one of game, weather, money, service, sensor, social, place or other';
    }
    if (
        !Array.isArray(v.fields) ||
        v.fields.length < 1 ||
        v.fields.length > TypeMaxFields
    ) {
        return `the type has 1 to ${TypeMaxFields} "fields"`;
    }
    const names = [];
    for (const [i, f] of v.fields.entries()) {
        if (!_.isPlainObject(f) || !_.isString(f.name) || !TypeFieldRe.test(f.name)) {
            return `the type's field ${i + 1} has a "name": a letter, then letters and digits, at most 32`;
        }
        if (names.includes(f.name)) {
            return `the type has two fields named ${f.name}`;
        }
        names.push(f.name);
        if (!TypeKinds.includes(f.kind)) {
            return `the type's field ${f.name} has a "kind": ${TypeKinds.join(', ')}`;
        }
    }
    //  what it also shows as: a shared type, and its fields from these
    if (
        undefined !== v.showsAs &&
        (!_.isPlainObject(v.showsAs) ||
            !_.isString(v.showsAs.type) ||
            !_.isPlainObject(v.showsAs.fields) ||
            _.isEmpty(v.showsAs.fields) ||
            _.some(
                v.showsAs.fields,
                f =>
                    !(_.isString(f) ? names.includes(f) : _.isPlainObject(f) && 'is' in f)
            ))
    ) {
        return 'the type\'s "showsAs" is { "type": a shared type, "fields": { its field: one of these fields\' names, or { "is": a value } } }';
    }
    return null;
}

//
//  How the program is built from its source, if the manifest says: {
//  compiler: "name@version", entry: one of the source's files, options: [
//  words ] }. Hubs check the compiler and options against their own lists
//  when they build it; here only the shape is checked. Undefined when not
//  given, a reason when it can't be published.
//
const CompilerRe = /^[a-z0-9@][a-z0-9@._/-]{0,40}@[0-9][0-9a-z.+-]{0,20}$/i;
exports.BuildMaxOptions = 32;
function programBuild(b, names) {
    if (undefined === b) {
        return undefined;
    }
    const how =
        'its manifest\'s "build" is { "compiler": "assemblyscript@0.28.20", "entry": one of its source files, "options": [ "-O3", ... ] }';
    if (!_.isPlainObject(b)) {
        return how;
    }
    const compiler = text(b.compiler, 64);
    if (!compiler || !CompilerRe.test(compiler)) {
        return `${how}: its "compiler" is a name and an exact version`;
    }
    if (!names.includes(b.entry)) {
        return `${how}: its "entry" is the name of one of its source files (${names.join(', ')})`;
    }
    const options = _.castArray(b.options || []);
    if (
        options.length > exports.BuildMaxOptions ||
        options.some(o => !_.isString(o) || o.length > 200 || /[\u0000-\u001f]/.test(o))
    ) {
        return `${how}: its "options" are at most ${exports.BuildMaxOptions} words, each on one line`;
    }
    return { compiler, entry: b.entry, options };
}

const fileOf = file => ({
    sha256: file.sha256,
    size: file.size,
    mediaType: file.mediaType,
});

//  A version, with its blob when there is one: a board serves its own files
//  (manifest.js), so a blob is uploaded only when atProto.publishing.blobs
//  asks for it
const withBlob = (version, blob) => (blob ? { ...version, blob } : version);

//  Whether the board uploads its files as blobs as well as serving them
const blobsOn = (config = Config()) =>
    true === _.get(config, 'atProto.publishing.blobs', false);

//  Whether a published record's files are blobs, as blobsOn() asks: every
//  version with one when on, none when off. A record that isn't is written
//  again, so turning blobs off frees the account's host of them
const blobsAsAsked = (record, config) => {
    const versions = _.get(record, 'value.versions', []);
    return blobsOn(config)
        ? versions.every(v => v && v.blob)
        : versions.every(v => !v || !v.blob);
};

//  The record for a piece and its file (|blob|, when uploaded)
function buildItem(piece, file, blob, config = Config(), now = new Date()) {
    return itemRecord(
        piece,
        file,
        'ANSI art',
        [withBlob({ form: 'ansi', file: fileOf(file), made: 'hand' }, blob)],
        config,
        now
    );
}

//
//  The record for a model, its preview picture and their files' blobs
//  (|blobs|: { model, image }, each when uploaded): the model first, then
//  the picture
//
function buildModelItem(piece, model, image, blobs, config = Config(), now = new Date()) {
    const record = itemRecord(
        piece,
        model,
        'a 3D model',
        [
            withBlob({ form: 'model', class: 'light', file: fileOf(model) }, blobs.model),
            withBlob({ form: 'image', file: fileOf(image) }, blobs.image),
        ],
        config,
        now
    );
    return { ...record, kind: 'object' };
}

//  The record for a board type and its file (|blob|, when uploaded)
function buildTypeItem(piece, file, blob, config = Config(), now = new Date()) {
    const record = itemRecord(
        piece,
        file,
        'a value type for live objects',
        [withBlob({ form: 'type', file: fileOf(file) }, blob)],
        config,
        now
    );
    const open = OpenLicences.includes(piece.licence.id);
    return {
        ...record,
        //  what it follows: basedOn under the final names (record_names.md §7)
        ...(piece.source
            ? { [isFinal(nsidPrefix(config)) ? 'basedOn' : 'source']: piece.source }
            : {}),
        kind: 'type',
        permissions: {
            use: 'anyone',
            copy: open ? 'anyone' : 'nobody',
            restyle: 'nobody',
            remix: open ? 'anyone' : 'nobody',
        },
    };
}

//
//  The record for a program, its source's files and their blobs (|blobs|:
//  { program, sources }, the latter in the files' order, each when uploaded): the
//  module first, then each source file under its name, the manifest beside
//  them
//
function buildProgramItem(
    piece,
    program,
    sources,
    blobs,
    config = Config(),
    now = new Date()
) {
    const record = itemRecord(
        piece,
        program,
        'a program for live objects',
        [
            withBlob({ form: 'program', file: fileOf(program) }, blobs.program),
            ...sources.map((source, i) =>
                withBlob(
                    {
                        form: 'source',
                        name: paths.basename(source.path),
                        file: fileOf(source),
                    },
                    blobs.sources[i]
                )
            ),
        ],
        config,
        now
    );
    const open = OpenLicences.includes(piece.licence.id);
    return {
        ...record,
        kind: 'program',
        manifest: piece.manifest,
        permissions: {
            use: 'anyone',
            copy: open ? 'anyone' : 'nobody',
            restyle: 'nobody',
            remix: open ? 'anyone' : 'nobody',
        },
    };
}

//  A piece's record, named after |file| unless the piece gives a name
function itemRecord(piece, file, what, versions, config, now) {
    const name =
        piece.name || text(paths.basename(file.path).replace(/\.[^.]*$/, ''), 80);
    const boardName = _.get(config, 'general.boardName', 'ENiGMA½ BBS');
    return {
        $type: assetTypes(nsidPrefix(config)).item,
        name,
        description: {
            short: piece.description || text(`${name}: ${what} from ${boardName}`, 300),
        },
        kind: 'art',
        themes: piece.themes,
        versions,
        rating: piece.rating,
        licence: piece.licence,
        //  shown by hubs; anything more needs a licence that allows it
        permissions: {
            use: 'anyone',
            copy: 'nobody',
            restyle: 'nobody',
            remix: 'nobody',
        },
        credit: piece.credit,
        createdAt: now.toISOString(),
    };
}

//  The largest model published (atProto.publishing.models.maxBytes)
function modelMaxBytes(config) {
    const max = _.get(config, 'atProto.publishing.models.maxBytes');
    return _.isFinite(max) && max > 0 ? max : exports.DefaultModelMaxBytes;
}

//  a size for messages: in kilobytes under a megabyte, bytes under one
const megabytes = bytes =>
    bytes < 1024
        ? `${bytes} bytes`
        : bytes < MB
          ? `${Math.round((bytes / 1024) * 10) / 10} KB`
          : `${Math.round((bytes / MB) * 10) / 10} MB`;

//  Why |body| isn't a binary glTF file, going by its header; null when it is
function glbProblem(body) {
    if (body.length < 12 || 'glTF' !== body.toString('latin1', 0, 4)) {
        return 'the model is not a binary glTF (.glb) file';
    }
    const version = body.readUInt32LE(4);
    if (2 !== version) {
        return `the model is glTF version ${version}: only version 2 is taken`;
    }
    const declared = body.readUInt32LE(8);
    if (declared !== body.length) {
        return `the model's header says it is ${declared} bytes long, but the file is ${body.length}: it is damaged or cut short`;
    }
    return null;
}

const isPng = body =>
    body.length > PngSignature.length &&
    0 === body.compare(PngSignature, 0, PngSignature.length, 0, PngSignature.length);

//
//  A model's or picture's file, |what| in messages, at most |maxBytes|: a
//  path, absolute or relative to the board's directory, as art's is. Calls
//  back with (problem, file): |file| as art's is ({ sha256, size,
//  mediaType, body, path }); |problem| is { missing } when there is no such
//  file, or { reason }. |limit| names the limit in messages.
//
function readFile(
    path,
    what,
    mediaType,
    maxBytes,
    cb,
    limit = 'atProto.publishing.models.maxBytes'
) {
    const full = paths.isAbsolute(path) ? path : paths.join(__dirname, '../../', path);
    fs.stat(full, (err, stats) => {
        if (err || !stats.isFile()) {
            return cb({ missing: path });
        }
        const tooLarge = size => ({
            reason: `the ${what} is ${size < 1024 ? megabytes(size) : `${megabytes(size)} (${size} bytes)`}, over the limit of ${megabytes(maxBytes)} (${limit})`,
        });
        if (stats.size > maxBytes) {
            return cb(tooLarge(stats.size));
        }
        fs.readFile(full, (err, body) => {
            if (err) {
                return cb({ missing: path });
            }
            //  it may have grown since
            if (body.length > maxBytes) {
                return cb(tooLarge(body.length));
            }
            return cb(null, {
                sha256: crypto.createHash('sha256').update(body).digest('hex'),
                size: body.length,
                mediaType,
                body,
                path: full,
            });
        });
    });
}

//
//  A piece's files: calls back with { piece, file }, and { image } beside
//  them for a model, or with { missing } or { reason } when it can't be
//  published
//
function findFiles(piece, config, cb) {
    //  a type's file, checked as the hub would in brief
    const typeFile = (path, done) =>
        readFile(
            path,
            'type',
            JsonMediaType,
            exports.TypeMaxBytes,
            (problem, file) => {
                if (problem) {
                    return done(problem);
                }
                const reason = typeProblem(file.body);
                return reason ? done({ reason }) : done(null, file);
            },
            'the most a type may be'
        );
    if (piece.type) {
        return typeFile(piece.type, (problem, file) => {
            if (problem || !piece.follows) {
                return cb(problem || { piece, file });
            }
            //  the version it follows, by its file's hash
            return readFile(
                piece.follows,
                'type',
                JsonMediaType,
                exports.TypeMaxBytes,
                (problem, before) =>
                    problem
                        ? cb(
                              problem.missing
                                  ? problem
                                  : {
                                        reason: `the version it follows: ${problem.reason}`,
                                    }
                          )
                        : before.sha256 === file.sha256
                          ? cb({
                                reason: 'it follows itself: "follows" names its own file',
                            })
                          : cb({ piece, file, follows: before }),
                'the most a type may be'
            );
        });
    }
    if (piece.program) {
        return readFile(
            piece.program,
            'program',
            WasmMediaType,
            exports.ProgramMaxBytes,
            (problem, program) => {
                if (problem) {
                    return cb(problem);
                }
                if (
                    program.body.length < 8 ||
                    0 !== program.body.compare(WasmSignature, 0, 8, 0, 8)
                ) {
                    return cb({
                        reason: 'the program is not a WebAssembly module (.wasm) of version 1',
                    });
                }
                //  each source file, then all of them together, at most
                //  SourceMaxBytes
                const sources = [];
                const next = i => {
                    if (i >= piece.sources.length) {
                        const total = _.sumBy(sources, 'size');
                        if (total > exports.SourceMaxBytes) {
                            return cb({
                                reason: `the program's source is ${megabytes(total)} together, over the limit of ${megabytes(exports.SourceMaxBytes)}`,
                            });
                        }
                        //  the board's own types its manifest names by file:
                        //  its values', and its other types'
                        const own = _.uniq(
                            [
                                _.get(piece, 'manifest.values'),
                                ..._.get(piece, 'manifest.moreValues', []),
                            ]
                                .filter(_.isPlainObject)
                                .map(t => t.type)
                        );
                        const typeFiles = {};
                        const nextType = j => {
                            if (j >= own.length) {
                                return cb({ piece, file: program, sources, typeFiles });
                            }
                            return typeFile(own[j], (problem, type) => {
                                if (problem) {
                                    return cb(
                                        problem.missing
                                            ? problem
                                            : {
                                                  reason: `the type its manifest names: ${problem.reason}`,
                                              }
                                    );
                                }
                                typeFiles[own[j]] = type;
                                return nextType(j + 1);
                            });
                        };
                        return nextType(0);
                    }
                    return readFile(
                        piece.sources[i],
                        'source',
                        SourceMediaType,
                        exports.SourceMaxBytes,
                        (problem, source) => {
                            if (problem) {
                                return cb(problem);
                            }
                            try {
                                new TextDecoder('utf-8', { fatal: true }).decode(
                                    source.body
                                );
                            } catch (e) {
                                return cb({
                                    reason: `the program's source file ${paths.basename(source.path)} is not UTF-8 text`,
                                });
                            }
                            sources.push(source);
                            return next(i + 1);
                        },
                        'the most a source may be'
                    );
                };
                return next(0);
            }
        );
    }
    if (!piece.model) {
        return Splash.findNamed(piece.art, config, file =>
            cb(file ? { piece, file } : { missing: piece.art })
        );
    }
    const max = modelMaxBytes(config);
    return readFile(piece.model, 'model', GlbMediaType, max, (problem, model) => {
        if (problem) {
            return cb(problem);
        }
        const reason = glbProblem(model.body);
        if (reason) {
            return cb({ reason });
        }
        return readFile(
            piece.image,
            'preview picture',
            PngMediaType,
            Math.min(max, exports.PreviewMaxBytes),
            (problem, image) => {
                if (problem) {
                    return cb(problem);
                }
                if (!isPng(image.body)) {
                    return cb({ reason: 'the preview picture is not a PNG file' });
                }
                const side = Math.max(
                    image.body.length >= 24 ? image.body.readUInt32BE(16) : 0,
                    image.body.length >= 24 ? image.body.readUInt32BE(20) : 0
                );
                if (side > exports.PreviewMaxPixels) {
                    return cb({
                        reason: `the preview picture is ${side} pixels on a side: at most ${exports.PreviewMaxPixels} are taken`,
                    });
                }
                return cb({ piece, file: model, image });
            },
            max > exports.PreviewMaxBytes ? 'the most hubs take for a preview' : undefined
        );
    });
}

const versionOf = (record, form) =>
    _.find(_.get(record, 'value.versions'), v => v && form === v.form);

//
//  Upload a piece's files, when the board uploads blobs (blobsOn()), and
//  call back with its record. A model whose picture alone changed
//  (|published|, its record now) keeps the model file the host already
//  has. What the host says when it refuses a model or its picture is
//  passed on, with the file's name. With blobs off nothing is uploaded:
//  the record names its files by hash, and the board serves them.
//
function uploadPiece(account, f, published, config, cb) {
    const on = blobsOn(config);
    const upload = (file, next) =>
        !on
            ? setImmediate(() => next(null, undefined))
            : AtProtoOAuth.boardUploadBlob(
                  account.did,
                  file.body,
                  file.mediaType,
                  (err, blob) => {
                      if (err && (f.image || f.sources)) {
                          const about = Errors.General(
                              `${paths.basename(file.path)}: ${err.reason || err.message}`,
                              err.reasonCode
                          );
                          about.status = err.status;
                          about.error = err.error;
                          return next(about);
                      }
                      return next(err, blob);
                  }
              );
    if (f.piece.type) {
        return upload(f.file, (err, blob) =>
            err ? cb(err) : cb(null, buildTypeItem(f.piece, f.file, blob, config))
        );
    }
    if (f.sources) {
        return upload(f.file, (err, program) => {
            if (err) {
                return cb(err);
            }
            const blobs = [];
            const next = i =>
                i >= f.sources.length
                    ? cb(
                          null,
                          buildProgramItem(
                              f.piece,
                              f.file,
                              f.sources,
                              { program, sources: blobs },
                              config
                          )
                      )
                    : upload(f.sources[i], (err, blob) => {
                          if (err) {
                              return cb(err);
                          }
                          blobs.push(blob);
                          return next(i + 1);
                      });
            return next(0);
        });
    }
    if (!f.image) {
        return upload(f.file, (err, blob) =>
            err ? cb(err) : cb(null, buildItem(f.piece, f.file, blob, config))
        );
    }
    const withModel = (err, model) => {
        if (err) {
            return cb(err);
        }
        return upload(f.image, (err, image) =>
            err
                ? cb(err)
                : cb(
                      null,
                      buildModelItem(f.piece, f.file, f.image, { model, image }, config)
                  )
        );
    };
    const had = on && _.get(versionOf(published, 'model'), 'blob');
    return had ? withModel(null, had) : upload(f.file, withModel);
}

//  Every record of |collection| in the account: [{ uri, cid, rkey, value }]
function listAll(did, collection, cb) {
    const out = [];
    const page = cursor =>
        AtProtoOAuth.boardRequest(
            did,
            'GET',
            'com.atproto.repo.listRecords',
            { repo: did, collection, limit: 100, cursor },
            (err, result) => {
                if (err) {
                    return cb(err);
                }
                for (const r of _.get(result, 'records', [])) {
                    out.push({
                        uri: r.uri,
                        cid: r.cid,
                        rkey: String(r.uri).split('/').pop(),
                        value: r.value,
                    });
                }
                return result && result.cursor && out.length < 10000
                    ? page(result.cursor)
                    : cb(null, out);
            }
        );
    return page(undefined);
}

//  |fn| over |list| one at a time; cb(err, results)
function series(list, fn, cb) {
    const results = [];
    const next = i => {
        if (i >= list.length) {
            return cb(null, results);
        }
        fn(list[i], (err, result) => {
            if (err) {
                return cb(err);
            }
            results.push(result);
            return next(i + 1);
        });
    };
    return next(0);
}

//
//  Publish the pieces: upload and write what is new, delete what was taken
//  off the list, and write the catalogue. Calls back with (err, { added,
//  kept, removed, held, missing, refused }), |missing| naming art and files
//  that weren't found, |refused| the entries that can't be published and
//  why ([ { entry, reason } ]): both are left out, and the rest is
//  published.
//
//  With nothing listed, what was published is deleted and the catalogue
//  emptied; an account that never had any art is left as it is.
//
//  A model already published is keyed by its file's hash, so when a listed
//  model can't be read, or fails a check, there is no telling which record
//  was its own. While any listed model is in that state, no model's record
//  is deleted: they are |held|, and stay in the catalogue, so a file
//  missing or half copied when this runs doesn't withdraw a model from the
//  hubs showing it. Taking the entry off the list, or mending it, lets
//  the deletions through.
//
function publishAssets(cb) {
    const config = Config();
    const Publishing = require('./publishing');
    const account = Publishing.getBoardAccount();
    if (!account) {
        return setImmediate(() =>
            cb(Errors.DoesNotExist('No board account is connected'))
        );
    }
    const types = assetTypes(nsidPrefix(config));
    const wanted = listed(config);
    const result = {
        added: [],
        kept: [],
        removed: [],
        held: [],
        missing: [],
        refused: wanted.refused,
    };
    //  listed models that aren't published this time
    let modelsOut = wanted.modelsRefused;

    //  each piece's file, or files
    series(
        wanted.pieces,
        (piece, next) =>
            findFiles(piece, config, found => {
                if ((piece.model || piece.program || piece.type) && !found.file) {
                    modelsOut += 1;
                }
                //  a manifest naming the board's own type by its file is
                //  published naming its address: this account's, by hash
                if (found.typeFiles && !_.isEmpty(found.typeFiles)) {
                    const address = t =>
                        _.isPlainObject(t)
                            ? `at://${account.did}/${types.item}/${found.typeFiles[t.type].sha256}`
                            : t;
                    const manifest = found.piece.manifest;
                    found.piece = {
                        ...found.piece,
                        manifest: {
                            ...manifest,
                            values: address(manifest.values),
                            ...(manifest.moreValues
                                ? { moreValues: manifest.moreValues.map(address) }
                                : {}),
                        },
                    };
                }
                if (found.missing) {
                    result.missing.push(found.missing);
                } else if (found.reason) {
                    const entry =
                        piece.name || piece.model || piece.program || piece.type;
                    Log.warn(
                        { entry, reason: found.reason },
                        'atProto.publishing.assets: an entry cannot be published; left out'
                    );
                    result.refused.push({ entry, reason: found.reason });
                }
                return next(null, found.file ? found : null);
            }),
        (err, found) => {
            const byHash = new Map();
            for (const f of found.filter(Boolean)) {
                //  the same art listed twice is published once
                if (!byHash.has(f.file.sha256)) {
                    byHash.set(f.file.sha256, f);
                }
            }
            listAll(account.did, types.item, (err, existing) => {
                if (err) {
                    return cb(err);
                }
                const have = new Map(existing.map(r => [r.rkey, r]));
                const unlisted = existing.filter(
                    r => !byHash.has(r.rkey) && RkeyRe.test(r.rkey)
                );
                //  a model's record waits while a listed model can't be
                //  published: it may be that one's
                const [held, stale] = _.partition(
                    unlisted,
                    r =>
                        modelsOut > 0 &&
                        (versionOf(r, 'model') ||
                            versionOf(r, 'program') ||
                            versionOf(r, 'type'))
                );
                //  a model published with another picture is written again
                //  and a program with another source or manifest, and any
                //  record whose blobs aren't as atProto.publishing.blobs asks
                const unchanged = f =>
                    have.has(f.file.sha256) &&
                    blobsAsAsked(have.get(f.file.sha256), config) &&
                    (!f.image ||
                        f.image.sha256 ===
                            _.get(
                                versionOf(have.get(f.file.sha256), 'image'),
                                'file.sha256'
                            )) &&
                    (!f.sources ||
                        (_.isEqual(
                            f.sources.map(source => [
                                paths.basename(source.path),
                                source.sha256,
                            ]),
                            _.get(have.get(f.file.sha256), 'value.versions', [])
                                .filter(v => v && 'source' === v.form)
                                .map(v => [v.name, _.get(v, 'file.sha256')])
                        ) &&
                            _.isEqual(
                                f.piece.manifest,
                                _.get(have.get(f.file.sha256), 'value.manifest')
                            )));
                //  a type's record names the version it follows: by its
                //  record, with its version, when it is published here
                for (const f of byHash.values()) {
                    if (f.follows) {
                        const before = have.get(f.follows.sha256);
                        f.piece = {
                            ...f.piece,
                            source: before
                                ? { uri: before.uri, cid: before.cid }
                                : {
                                      uri: `at://${account.did}/${types.item}/${f.follows.sha256}`,
                                  },
                        };
                    }
                }
                //  every listed file, for the board's manifest (manifest.js)
                result.files = require('./manifest').entriesOf(
                    [...byHash.values()],
                    account.did,
                    types.item
                );
                const add = [...byHash.values()].filter(f => !unchanged(f));
                const refs = [...byHash.keys()]
                    .filter(hash => unchanged(byHash.get(hash)))
                    .map(hash => {
                        result.kept.push(hash);
                        return { uri: have.get(hash).uri, cid: have.get(hash).cid };
                    });

                series(
                    add,
                    (f, next) =>
                        uploadPiece(
                            account,
                            f,
                            have.get(f.file.sha256),
                            config,
                            (err, record) => {
                                if (err) {
                                    return next(err);
                                }
                                AtProtoOAuth.boardRequest(
                                    account.did,
                                    'POST',
                                    'com.atproto.repo.putRecord',
                                    {
                                        repo: account.did,
                                        collection: types.item,
                                        rkey: f.file.sha256,
                                        record,
                                    },
                                    (err, written) => {
                                        if (err) {
                                            return next(err);
                                        }
                                        result.added.push(f.file.sha256);
                                        refs.push({ uri: written.uri, cid: written.cid });
                                        return next(null);
                                    }
                                );
                            }
                        ),
                    err => {
                        if (err) {
                            return cb(err);
                        }
                        series(
                            stale,
                            (r, next) =>
                                AtProtoOAuth.boardRequest(
                                    account.did,
                                    'POST',
                                    'com.atproto.repo.deleteRecord',
                                    {
                                        repo: account.did,
                                        collection: types.item,
                                        rkey: r.rkey,
                                    },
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
                                for (const r of held) {
                                    result.held.push(r.rkey);
                                    refs.push({ uri: r.uri, cid: r.cid });
                                }
                                const write = () =>
                                    writeCatalogue(account, types, refs, config, err => {
                                        if (err) {
                                            return cb(err);
                                        }
                                        Log.info(
                                            {
                                                added: result.added.length,
                                                kept: result.kept.length,
                                                removed: result.removed.length,
                                                held: result.held.length,
                                                missing: result.missing.length,
                                                refused: result.refused.length,
                                            },
                                            'Board art published'
                                        );
                                        return cb(null, result);
                                    });
                                if (refs.length || result.removed.length) {
                                    return write();
                                }
                                //  nothing to list and nothing deleted: only
                                //  a catalogue still naming pieces is emptied
                                return listAll(
                                    account.did,
                                    types.catalogue,
                                    (err, catalogues) => {
                                        if (err) {
                                            return cb(err);
                                        }
                                        const self = _.find(catalogues, {
                                            rkey: 'self',
                                        });
                                        return _.get(self, 'value.items', []).length
                                            ? write()
                                            : cb(null, result);
                                    }
                                );
                            }
                        );
                    }
                );
            });
        }
    );
}

//  The catalogue: the board's pieces, in the order listed
function writeCatalogue(account, types, refs, config, cb) {
    const boardName = _.get(config, 'general.boardName', 'ENiGMA½ BBS');
    return AtProtoOAuth.boardRequest(
        account.did,
        'POST',
        'com.atproto.repo.putRecord',
        {
            repo: account.did,
            collection: types.catalogue,
            rkey: 'self',
            record: {
                $type: types.catalogue,
                name: text(`${boardName}'s art`, 100),
                items: refs.map(ref => ({ uri: ref.uri, cid: ref.cid })),
                createdAt: new Date().toISOString(),
            },
        },
        err => cb(err)
    );
}
