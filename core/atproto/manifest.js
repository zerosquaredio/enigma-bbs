/* jslint node: true */
'use strict';

//
//  The board's manifest (the hub's build_board_manifest.md): one record,
//  key self, listing every file of what the board needs a hub to set up by
//  default, each by its SHA-256, size and kind, and what it is for. The hub
//  fetches each from the board itself, through its tunnel, by
//  nexus.cyberspace.leaf.getFile, and keeps a copy under its own limits; so
//  every file listed is served here (lookup()) while it is listed.
//
//  Built from what the board publishes: its art, models (and their
//  pictures), programs (and their sources) and types (assets.js), its
//  rooms' own models and sounds (places.js), its looks by slot
//  (looks.js), its voices (the hub's build_voice.md §2e: Kokoro voice
//  files its members may speak their typed lines in), and its splash
//  screen and emblem when they are offered. Written only when it changes.
//
const Config = require('../config').get;
const AtProtoOAuth = require('./oauth_client');
const Splash = require('./splash');
const HubProtocols = require('./hub_protocols');
const Places = require('./places');
const { manifestTypes, DefaultNsidPrefix } = require('./const');

const _ = require('lodash');
const crypto = require('crypto');
const fs = require('fs');
const paths = require('path');
const Hjson = require('hjson');

exports.MaxFiles = 500;
exports.entriesOf = entriesOf;
exports.artEntries = artEntries;
exports.buildManifest = buildManifest;
exports.publishManifest = publishManifest;
exports.lookup = lookup;
exports.listed = () => {
    loadServed();
    return [...served.values()];
};
exports._reset = () => {
    served.clear();
    loaded = false;
};

const AnsiMediaType = 'text/x-ansi';

//  The files the manifest lists now, by hash: { sha256, size, kind,
//  mediaType, for, path }. Kept on disk too (servedPath()), so that a board
//  just started serves what it last listed at once, before it has
//  published again: a hub that fetches in that moment isn't told 404
const served = new Map();
let loaded = false;

//  (none where the board has no database folder: kept in memory only)
function servedPath(config = Config()) {
    const db = _.get(config, 'paths.db');
    return _.isString(db) && db ? paths.join(db, 'atproto', 'served.json') : null;
}

//  What was last listed, read once, when nothing has been listed since
//  this board started
function loadServed() {
    if (loaded) {
        return;
    }
    loaded = true;
    if (served.size) {
        return;
    }
    const path = servedPath();
    if (!path) {
        return;
    }
    try {
        const kept = JSON.parse(fs.readFileSync(path, 'utf8'));
        for (const e of Array.isArray(kept) ? kept.slice(0, exports.MaxFiles) : []) {
            if (
                e &&
                _.isString(e.sha256) &&
                /^[0-9a-f]{64}$/.test(e.sha256) &&
                _.isString(e.path)
            ) {
                served.set(
                    e.sha256,
                    _.pick(e, ['sha256', 'size', 'kind', 'mediaType', 'for', 'path'])
                );
            }
        }
    } catch (e) {
        //  none kept yet
    }
}

function saveServed() {
    const path = servedPath();
    if (!path) {
        return;
    }
    try {
        fs.mkdirSync(paths.dirname(path), { recursive: true });
        const list = [...served.values()].map(e =>
            _.pick(e, ['sha256', 'size', 'kind', 'mediaType', 'for', 'path'])
        );
        fs.writeFileSync(`${path}.tmp`, JSON.stringify(list));
        fs.renameSync(`${path}.tmp`, path);
    } catch (e) {
        //  served from memory all the same
    }
}

function nsidPrefix(config = Config()) {
    return _.get(config, 'atProto.publishing.nsidPrefix') || DefaultNsidPrefix;
}

//  "1.0" from "board=1.0"
const versionOf = said => String(said).split('=')[1];

//  The kind of a piece's main file
function kindOf(f) {
    if (f.piece.model) {
        return 'model';
    }
    if (f.piece.program) {
        return 'program';
    }
    if (f.piece.type) {
        return 'type';
    }
    return AnsiMediaType === f.file.mediaType ? 'ansi' : 'picture';
}

const entry = (file, kind, forWhat) => ({
    sha256: file.sha256,
    size: file.size,
    kind,
    mediaType: file.mediaType,
    for: forWhat,
    path: file.path,
});

//
//  The manifest's entries for the pieces publishAssets() found (each
//  { piece, file }, with { image } for a model and { sources } for a
//  program), each for its asset record, at://<did>/<item type>/<its hash>
//
function entriesOf(found, did, itemType) {
    const out = [];
    for (const f of found) {
        if (!f || !f.file) {
            continue;
        }
        const record = `at://${did}/${itemType}/${f.file.sha256}`;
        out.push(entry(f.file, kindOf(f), record));
        if (f.image) {
            out.push(entry(f.image, 'picture', record));
        }
        for (const source of f.sources || []) {
            out.push(entry(source, 'source', record));
        }
    }
    return out;
}

//  The splash screen and emblem, as entries, when they are offered: the
//  splash only as the sysop agreed to it, by its hash, as it is served
function artEntries(account, config, cb) {
    return Splash.find(config, splash => {
        const out = [];
        if (
            splash &&
            true === account.splashShown &&
            splash.sha256 === account.splashSha256
        ) {
            out.push(entry({ ...splash, mediaType: AnsiMediaType }, 'ansi', 'splash'));
        }
        if (!Splash.emblemNamed(config)) {
            return cb(out);
        }
        return Splash.findEmblem(config, emblem => {
            if (emblem) {
                out.push(
                    entry({ ...emblem, mediaType: AnsiMediaType }, 'ansi', 'emblem')
                );
            }
            return cb(out);
        });
    });
}

//
//  The board's gallery (the hub's build_galleries.md, leaf 1.2): the file
//  atProto.publishing.gallery names (a path, absolute or from the board's
//  directory, as a model's is) and the gallery files it includes, each in
//  the gallery's own folder, read now. Calls back with the entries for
//  them (kind "gallery", each with its path from that folder), and the
//  folder, so the models in it can say their paths too; none where there
//  is no gallery. A file that can't be read is left out; the hub reads
//  what's there.
//
exports.MaxGalleryFiles = 64;
exports.MaxGalleryBytes = 256 * 1024;
const MaxGalleryDepth = 6;

function galleryEntries(config, cb) {
    const named = _.get(config, 'atProto.publishing.gallery');
    if (!_.isString(named) || !named) {
        return setImmediate(() => cb([], null));
    }
    const top = paths.isAbsolute(named) ? named : paths.join(__dirname, '../../', named);
    const root = paths.dirname(top);
    const inside = full => {
        const rel = paths.relative(root, full);
        return !!rel && !rel.startsWith('..') && !paths.isAbsolute(rel);
    };
    const out = [];
    const seen = new Set();
    const read = (full, depth) => {
        if (
            seen.has(full) ||
            out.length >= exports.MaxGalleryFiles ||
            depth > MaxGalleryDepth ||
            !inside(full)
        ) {
            return;
        }
        seen.add(full);
        let body;
        try {
            if (fs.statSync(full).size > exports.MaxGalleryBytes) {
                return;
            }
            body = fs.readFileSync(full);
        } catch (e) {
            return;
        }
        out.push({
            sha256: crypto.createHash('sha256').update(body).digest('hex'),
            size: body.length,
            kind: 'gallery',
            mediaType: 'text/plain; charset=utf-8',
            for: 'gallery',
            path: full,
            galleryPath: paths.relative(root, full).split(paths.sep).join('/'),
        });
        //  the files it includes, where they are
        let g;
        try {
            g = Hjson.parse(body.toString('utf8'));
        } catch (e) {
            return;
        }
        for (const item of _.isPlainObject(g) && Array.isArray(g.items) ? g.items : []) {
            if (
                _.isPlainObject(item) &&
                _.isString(item.include) &&
                !paths.isAbsolute(item.include) &&
                !item.include.includes('\\')
            ) {
                read(paths.join(paths.dirname(full), item.include), depth + 1);
            }
        }
    };
    read(top, 0);
    return setImmediate(() => cb(out, out.length ? root : null));
}

//  A Kokoro voice: 510 rows of 256 numbers (float32), always this size
exports.VoiceBytes = 510 * 256 * 4;
exports.MaxVoices = 50;

//  Why |body| isn't a Kokoro voice, or null
function voiceProblem(body) {
    if (body.length !== exports.VoiceBytes) {
        return `not a Kokoro voice (one is ${exports.VoiceBytes} bytes)`;
    }
    for (let i = 0; i < body.length; i += 4) {
        const v = body.readFloatLE(i);
        if (!Number.isFinite(v) || Math.abs(v) > 8) {
            return 'not a Kokoro voice (its numbers are out of range)';
        }
    }
    return null;
}
exports.voiceProblem = voiceProblem;

//  A voice's name from its file's: "neon-cat.kokoro" is "Neon cat"
function voiceTitle(file) {
    const t = paths
        .basename(file)
        .replace(/\.kokoro$/i, '')
        .replace(/[-_.]+/g, ' ')
        .trim()
        .slice(0, 40);
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : 'A voice';
}

//  The voices the board offers its members (atProto.publishing.voices
//  (leaf 1.3): each a path to a .kokoro file, absolute or from the board's
//  directory, or { path, title, credit }); those that aren't voices are
//  logged and left out
function voiceEntries(config, log = () => {}) {
    const given = _.get(config, 'atProto.publishing.voices');
    const out = [];
    for (const v of Array.isArray(given) ? given.slice(0, exports.MaxVoices) : []) {
        const named = _.isString(v)
            ? v
            : _.isPlainObject(v) && _.isString(v.path)
              ? v.path
              : null;
        if (!named) {
            continue;
        }
        const full = paths.isAbsolute(named)
            ? named
            : paths.join(__dirname, '../../', named);
        let body;
        try {
            body = fs.readFileSync(full);
        } catch (e) {
            log(`voice ${named}: ${e.message}`);
            continue;
        }
        const problem = voiceProblem(body);
        if (problem) {
            log(`voice ${named}: ${problem}`);
            continue;
        }
        const title =
            _.isPlainObject(v) && _.isString(v.title) && v.title.trim()
                ? v.title
                      .replace(/[\u0000-\u001f\u007f]/g, '')
                      .trim()
                      .slice(0, 40)
                : voiceTitle(full);
        const credit = _.isPlainObject(v) ? Places.creditOf(v.credit) : null;
        out.push(
            _.omitBy(
                {
                    sha256: crypto.createHash('sha256').update(body).digest('hex'),
                    size: body.length,
                    kind: 'voice',
                    mediaType: 'application/x-kokoro-voice',
                    for: 'voice',
                    path: full,
                    title,
                    credit: credit || undefined,
                },
                _.isUndefined
            )
        );
    }
    return out;
}
exports.voiceEntries = voiceEntries;

//  |entries| with their paths from the gallery's folder |root|, those in it
//  (a model a gallery names by its path)
function withGalleryPaths(entries, root) {
    if (!root) {
        return entries;
    }
    return entries.map(e => {
        if (e.galleryPath || !_.isString(e.path) || !paths.isAbsolute(e.path)) {
            return e;
        }
        const rel = paths.relative(root, e.path);
        return !rel || rel.startsWith('..') || paths.isAbsolute(rel)
            ? e
            : { ...e, galleryPath: rel.split(paths.sep).join('/') };
    });
}

//  The record: each file once, the first entry for it kept, at most MaxFiles
function buildManifest(entries, config = Config(), now = new Date()) {
    const seen = new Set();
    const files = [];
    for (const e of entries) {
        if (seen.has(e.sha256) || files.length >= exports.MaxFiles) {
            continue;
        }
        seen.add(e.sha256);
        files.push(
            _.omitBy(
                {
                    sha256: e.sha256,
                    size: e.size,
                    kind: e.kind,
                    mediaType: e.mediaType,
                    for: e.for,
                    //  the level it was made for, and how (leaf 1.1)
                    level: e.level,
                    made: e.made,
                    //  who made a slot's look, and its licence
                    credit: e.credit,
                    //  where it is from the board's gallery's folder (leaf
                    //  1.2): a gallery file's, and a model's in that folder
                    path: e.galleryPath,
                    //  a voice's name (leaf 1.3)
                    title: e.title,
                },
                _.isUndefined
            )
        );
    }
    return {
        $type: manifestTypes(nsidPrefix(config)).manifest,
        protocols: [HubProtocols.Board, HubProtocols.Leaf].map(said => ({
            name: said.split('=')[0],
            version: versionOf(said),
        })),
        files,
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
        updatedAt: now.toISOString(),
    };
}

//  Whether two manifests say the same, whenever written
const same = (a, b) =>
    !!a && !!b && _.isEqual(_.omit(a, ['updatedAt']), _.omit(b, ['updatedAt']));

//
//  Publish the manifest for |entries| (entriesOf()) and the board's splash
//  and emblem; from now on the files it lists are served. Written only when
//  it differs from the one published. cb(err)
//
function publishManifest(account, entries, cb) {
    const config = Config();
    return artEntries(account, config, art =>
        galleryEntries(config, (gallery, root) => {
            //  the gallery's files first, its top one first (the hub reads it so)
            const all = withGalleryPaths(
                [...gallery, ...art, ...voiceEntries(config), ...entries],
                root
            );
            served.clear();
            loaded = true;
            for (const e of all) {
                if (!served.has(e.sha256) && served.size < exports.MaxFiles) {
                    served.set(e.sha256, e);
                }
            }
            saveServed();
            const record = buildManifest(all, config);
            const collection = record.$type;
            return AtProtoOAuth.boardRequest(
                account.did,
                'GET',
                'com.atproto.repo.getRecord',
                { repo: account.did, collection, rkey: 'self' },
                (err, existing) => {
                    //  none yet (or not readable): write it
                    if (!err && same(_.get(existing, 'value'), record)) {
                        return cb(null);
                    }
                    return AtProtoOAuth.boardRequest(
                        account.did,
                        'POST',
                        'com.atproto.repo.putRecord',
                        { repo: account.did, collection, rkey: 'self', record },
                        err => cb(err || null)
                    );
                }
            );
        })
    );
}

//
//  A file the manifest lists, by its hash: cb({ body, mediaType }) or
//  cb(null). The splash and emblem are left to the splash handler, which
//  checks the sysop's agreement each time. The file is read again, and
//  only served if it is still the one listed.
//
function lookup(sha256, cb) {
    loadServed();
    const e = served.get(String(sha256).toLowerCase());
    if (!e || !e.path || 'splash' === e.for || 'emblem' === e.for) {
        return setImmediate(() => cb(null));
    }
    return fs.readFile(e.path, (err, body) => {
        if (err || crypto.createHash('sha256').update(body).digest('hex') !== e.sha256) {
            return cb(null);
        }
        return cb({ body, mediaType: e.mediaType || 'application/octet-stream' });
    });
}
