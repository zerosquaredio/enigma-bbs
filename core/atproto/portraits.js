/* jslint node: true */
'use strict';

//
//  Members' portraits for the board's hub (fork plan F23; assets spec §5):
//  with atProto.hub.portraits on, the board keeps a gallery of portraits,
//  ANSI art and PNGs in atProto.hub.portraits.path (art/portraits/ by
//  default), and a member picks one on their hub settings screen. The sysop
//  can give anyone a portrait of their own (oputil.js atproto portrait),
//  which is copied into the gallery's members/ directory.
//
//  Each reported member with a portrait gets a claim beside them in the
//  presence report (hub_presence.js), naming the file by its SHA-256; the
//  hub fetches it from /assets/<sha256> through the tunnel, as it does the
//  splash screen, checks it and draws them with it.
//
//  A member's pick is AtProtoHubPortrait, the file's path in the gallery
//  ("neon.ans", "members/ana-1a2b3c4d.ans"), and
//  AtProtoHubPortraitAvailable: "always" (the default), or "on-leaf", only
//  while they are on this board.
//

//  ENiGMA½
const Config = require('../config.js').get;
const UserProps = require('../user_property.js');
const Log = require('../logger.js').log;
const { readSAUCE } = require('../sauce.js');

//  deps
const _ = require('lodash');
const crypto = require('crypto');
const fs = require('graceful-fs');
const paths = require('path');

//  as the hub takes them (build_members_assets.md, decisions 2 and 11)
const MaxAnsiBytes = 64 * 1024;
const MaxPngBytes = 256 * 1024;
const MaxPngPixels = 512;
const MaxDescription = 200;
const DefaultPath = 'art/portraits/';
const MembersDir = 'members';
const Slot = 'portrait';

const Available = {
    always: 'always',
    onLeaf: 'on-leaf',
};

const Forms = {
    '.ans': { form: 'ansi', mediaType: 'text/x-ansi', maxBytes: MaxAnsiBytes },
    '.asc': { form: 'ansi', mediaType: 'text/x-ansi', maxBytes: MaxAnsiBytes },
    '.png': { form: 'image', mediaType: 'image/png', maxBytes: MaxPngBytes },
};

const PngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

exports.MaxAnsiBytes = MaxAnsiBytes;
exports.MaxPngBytes = MaxPngBytes;
exports.MaxPngPixels = MaxPngPixels;
exports.MembersDir = MembersDir;
exports.Available = Available;
exports.isEnabled = isEnabled;
exports.galleryDir = galleryDir;
exports.isGalleryName = isGalleryName;
exports.file = file;
exports.list = list;
exports.choices = choices;
exports.portraitOf = portraitOf;
exports.availableOf = availableOf;
exports.setPortrait = setPortrait;
exports.claimFor = claimFor;
exports.claimOf = claimOf;
exports.lookup = lookup;
exports.copyIn = copyIn;
exports._reset = () => {
    cache.clear();
    logged.clear();
};

const withConfig = (config, cb) =>
    !cb && _.isFunction(config) ? [Config(), config] : [config || Config(), cb];

function isEnabled(config = Config()) {
    const atProto = config.atProto || {};
    return true === atProto.enabled && true === _.get(atProto, 'hub.portraits.enabled');
}

//  The gallery's directory: atProto.hub.portraits.path, absolute or relative
//  to the board's directory, as art paths are
function galleryDir(config = Config()) {
    const path = _.get(config, 'atProto.hub.portraits.path');
    const dir = _.isString(path) && path.trim() ? path.trim() : DefaultPath;
    return paths.isAbsolute(dir) ? dir : paths.join(__dirname, '../../', dir);
}

const formOf = name => Forms[paths.extname(name).toLowerCase()] || null;

//
//  Whether |name| can be a file in the gallery: a file name there, or one in
//  its members/ directory, with a portrait's extension; never anything
//  outside it
//
function isGalleryName(name) {
    if (!_.isString(name)) {
        return false;
    }
    const parts = name.split('/');
    const base = parts[parts.length - 1];
    const okBase = base && !base.startsWith('.') && !/[\\/:\0]/.test(base);
    const okDir = 1 === parts.length || (2 === parts.length && MembersDir === parts[0]);
    return Boolean(okBase && okDir && formOf(base));
}

const fullPathOf = (name, config) => paths.join(galleryDir(config), ...name.split('/'));

//  ── Checking files ─────────────────────────────────────────────────────────

//  full path -> { mtimeMs, size, problem, info }, so a report doesn't read
//  every file each minute: a file is read again only once it changes
const cache = new Map();

function pngProblem(body) {
    if (
        body.length < 24 ||
        0 !== body.compare(PngSignature, 0, 8, 0, 8) ||
        'IHDR' !== body.toString('latin1', 12, 16)
    ) {
        return 'not a PNG file';
    }
    const width = body.readUInt32BE(16);
    const height = body.readUInt32BE(20);
    if (width > MaxPngPixels || height > MaxPngPixels) {
        return `${width}x${height} pixels: at most ${MaxPngPixels} a side`;
    }
    return null;
}

//  { title, author, group }, each '' when the file has no SAUCE
function sauceOf(body) {
    let sauce = { title: '', author: '', group: '' };
    readSAUCE(body, (err, found) => {
        if (!err && found) {
            sauce = _.pick(found, ['title', 'author', 'group']);
        }
    });
    return sauce;
}

//
//  The file at |fullPath| as a portrait: calls back with (problem, info),
//  |problem| a reason in words, |info| { name, path, form, mediaType,
//  size, sha256, sauce }. |name| is how the gallery names it.
//
function inspect(fullPath, name, cb) {
    const type = formOf(fullPath);
    if (!type) {
        return setImmediate(cb, 'not ANSI art (.ans, .asc) or a PNG');
    }
    fs.stat(fullPath, (err, stats) => {
        if (err || !stats.isFile()) {
            return cb('no such file');
        }
        const cached = cache.get(fullPath);
        if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
            return cb(
                cached.problem,
                cached.info && Object.assign({}, cached.info, { name })
            );
        }
        const remember = (problem, info) => {
            cache.set(fullPath, {
                mtimeMs: stats.mtimeMs,
                size: stats.size,
                problem,
                info,
            });
            return cb(problem, info);
        };
        if (0 === stats.size) {
            return remember('empty');
        }
        if (stats.size > type.maxBytes) {
            return remember(
                `${stats.size} bytes: at most ${type.maxBytes} for ${'ansi' === type.form ? 'ANSI art' : 'a PNG'}`
            );
        }
        fs.readFile(fullPath, (err, body) => {
            if (err) {
                return cb(`could not be read (${err.code || err.message})`);
            }
            const problem = 'image' === type.form ? pngProblem(body) : null;
            if (problem) {
                return remember(problem);
            }
            return remember(null, {
                name,
                path: fullPath,
                form: type.form,
                mediaType: type.mediaType,
                size: body.length,
                sha256: crypto.createHash('sha256').update(body).digest('hex'),
                sauce: 'ansi' === type.form ? sauceOf(body) : null,
            });
        });
    });
}

//  The gallery's file |name|: (problem, info), as inspect() gives them
function file(name, config, cb) {
    [config, cb] = withConfig(config, cb);
    if (!isGalleryName(name)) {
        return setImmediate(cb, 'not a file in the gallery');
    }
    return inspect(fullPathOf(name, config), name, cb);
}

//  The portraits in one of the gallery's directories, '' or members/
function listDir(subdir, config, cb) {
    const dir = subdir ? paths.join(galleryDir(config), subdir) : galleryDir(config);
    fs.readdir(dir, (err, entries) => {
        if (err) {
            return cb([]);
        }
        const names = entries
            .map(entry => (subdir ? `${subdir}/${entry}` : entry))
            .filter(isGalleryName)
            .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
        const found = [];
        const next = i => {
            if (i >= names.length) {
                return cb(found);
            }
            inspect(fullPathOf(names[i], config), names[i], (problem, info) => {
                if (info) {
                    found.push(info);
                }
                return next(i + 1);
            });
        };
        return next(0);
    });
}

//
//  The gallery's portraits, each as inspect() gives it, sorted by name:
//  those in its directory and, with { members: true }, those in its
//  members/ directory after them. Files that can't be offered are left out
//
function list(options, config, cb) {
    [config, cb] = withConfig(config, cb);
    listDir('', config, top => {
        if (!_.get(options, 'members')) {
            return cb(top);
        }
        return listDir(MembersDir, config, members => cb(top.concat(members)));
    });
}

//
//  What |user| may pick from: the gallery's own portraits, and the one they
//  have now if the sysop made it for them (members/), first
//
function choices(user, config, cb) {
    [config, cb] = withConfig(config, cb);
    list({}, config, gallery => {
        const current = portraitOf(user);
        if (!current || !current.startsWith(`${MembersDir}/`)) {
            return cb(gallery);
        }
        return file(current, config, (problem, info) =>
            cb(info ? [info].concat(gallery) : gallery)
        );
    });
}

//  ── A member's pick ────────────────────────────────────────────────────────

//  The gallery name of |user|'s portrait, or null
function portraitOf(user) {
    const name = user.getProperty(UserProps.AtProtoHubPortrait);
    return _.isString(name) && name ? name : null;
}

function availableOf(user) {
    return Available.onLeaf === user.getProperty(UserProps.AtProtoHubPortraitAvailable)
        ? Available.onLeaf
        : Available.always;
}

//
//  Give |user| the gallery's file |name| as their portrait, |available|
//  'always' or 'on-leaf'; a null |name| takes it away. The hub hears of it
//  with the next report, soon
//
function setPortrait(user, name, available, cb) {
    const done = err => {
        if (!err) {
            require('./hub_presence.js').reportSoon();
        }
        return cb(err);
    };
    if (null === name) {
        return user.removeProperties(
            [UserProps.AtProtoHubPortrait, UserProps.AtProtoHubPortraitAvailable],
            done
        );
    }
    if (!isGalleryName(name)) {
        return setImmediate(cb, new Error(`"${name}" is not a file in the gallery`));
    }
    return user.persistProperties(
        {
            [UserProps.AtProtoHubPortrait]: name,
            [UserProps.AtProtoHubPortraitAvailable]:
                Available.onLeaf === available ? Available.onLeaf : Available.always,
        },
        done
    );
}

//  ── The claim, in the report ───────────────────────────────────────────────

//  The claim for |info|, as the hub takes it (build_members_assets.md,
//  decision 4)
function claimOf(info, available) {
    const sauce = info.sauce || {};
    const fallback = paths.basename(info.name).replace(/\.[^.]*$/, '');
    const claim = {
        slot: Slot,
        available: Available.onLeaf === available ? Available.onLeaf : Available.always,
        description: { short: (sauce.title || fallback).slice(0, MaxDescription) },
    };
    const credit = _.pickBy(_.pick(sauce, ['author', 'group']), v => v);
    if (!_.isEmpty(credit)) {
        claim.credit = credit;
    }
    claim.versions = [
        {
            form: info.form,
            sha256: info.sha256,
            size: info.size,
            mediaType: info.mediaType,
        },
    ];
    return claim;
}

//  user ID -> the last problem logged with their portrait, so each is logged
//  once rather than every minute
const logged = new Map();

//
//  The claim for |user|'s portrait, or null when portraits are off, they
//  have none, or theirs can't be offered (logged once)
//
function claimFor(user, config, cb) {
    [config, cb] = withConfig(config, cb);
    const name = isEnabled(config) ? portraitOf(user) : null;
    if (!name) {
        return setImmediate(cb, null);
    }
    return file(name, config, (problem, info) => {
        if (problem) {
            const said = `${name}: ${problem}`;
            if (logged.get(user.userId) !== said) {
                Log.warn(
                    { user: user.username, portrait: name, reason: problem },
                    "A member's portrait can't be offered to the hub"
                );
                logged.set(user.userId, said);
            }
            return cb(null);
        }
        logged.delete(user.userId);
        return cb(claimOf(info, availableOf(user)));
    });
}

//  ── Serving ────────────────────────────────────────────────────────────────

//
//  The portrait with this hash, from the gallery (its members/ directory
//  too), as { body, mediaType }, or null. Served at /assets/<sha256> for
//  the hub to fetch: the file is read again, and its hash checked
//
function lookup(sha256, config, cb) {
    [config, cb] = withConfig(config, cb);
    if (!isEnabled(config)) {
        return setImmediate(cb, null);
    }
    list({ members: true }, config, found => {
        const info = found.find(f => f.sha256 === sha256);
        if (!info) {
            return cb(null);
        }
        fs.readFile(info.path, (err, body) => {
            const ok =
                !err && crypto.createHash('sha256').update(body).digest('hex') === sha256;
            return cb(ok ? { body, mediaType: info.mediaType } : null);
        });
    });
}

//  ── The sysop's portraits for members (oputil.js atproto portrait) ────────

//
//  Copy |source| (a path anywhere on disk) into the gallery's members/
//  directory as a portrait for |user|, and give it to them. The copy is
//  named by their user name and the start of its hash, so it neither takes
//  another's name nor changes once given. Calls back with (err, info).
//
function copyIn(user, source, available, config, cb) {
    [config, cb] = withConfig(config, cb);
    const full = paths.resolve(source);
    inspect(full, paths.basename(full), (problem, info) => {
        if (problem) {
            return cb(new Error(`${source}: ${problem}`));
        }
        const owner =
            String(user.username)
                .toLowerCase()
                .replace(/[^a-z0-9_-]+/g, '_')
                .replace(/^[_.]+/, '') || `user${user.userId}`;
        const ext = paths.extname(full).toLowerCase();
        const name = `${MembersDir}/${owner}-${info.sha256.slice(0, 12)}${ext}`;
        const dest = fullPathOf(name, config);
        const copy = next => (full === dest ? next(null) : fs.copyFile(full, dest, next));
        fs.mkdir(paths.dirname(dest), { recursive: true }, err => {
            if (err) {
                return cb(err);
            }
            copy(err => {
                if (err) {
                    return cb(err);
                }
                return setPortrait(user, name, available, err =>
                    cb(err, err ? null : Object.assign({}, info, { name, path: dest }))
                );
            });
        });
    });
}
