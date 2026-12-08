/* jslint node: true */
/* eslint-disable no-console */
'use strict';

//  ENiGMA½
const {
    printUsageAndSetExitCode,
    argv,
    ExitCodes,
    initConfigAndDatabases,
} = require('./oputil_common.js');
const getHelpFor = require('./oputil_help.js').getHelpFor;

//  deps
const _ = require('lodash');
const moment = require('moment');

exports.handleAtProtoCommand = handleAtProtoCommand;

//
//  oputil.js atproto: AT Protocol admission (core/atproto/admission/)
//
//    invite add HANDLE|DID [--groups G1,G2] [--days N]
//    invite list
//    invite revoke ID
//    invite-code add [--uses N] [--groups G1,G2] [--days N]
//    invite-code list
//    invite-code revoke ID
//    portrait USER FILE|none [--on-leaf]
//

const Admission = () => require('../atproto/admission');

function fail(message) {
    process.exitCode = ExitCodes.ERROR;
    console.error(message);
}

//  --groups "a, b" as ["a", "b"]; none: the board's default groups
function groupsArg() {
    if (undefined === argv.groups || true === argv.groups) {
        return [];
    }
    return _.uniq(
        String(argv.groups)
            .split(',')
            .map(g => g.trim())
            .filter(Boolean)
    );
}

//  --days N as seconds, undefined for none, or null if not a positive number
function lifetimeArg() {
    if (undefined === argv.days) {
        return undefined;
    }
    const days = Number(argv.days);
    return _.isFinite(days) && days > 0 ? Math.round(days * 24 * 60 * 60) : null;
}

const when = ts => (ts ? moment.unix(ts).format('YYYY-MM-DD HH:mm') : '-');
const groupsText = groups => (groups.length > 0 ? groups.join(',') : '(default)');

//
//  The DID |input| names: as is, if it is one; otherwise looked up as a
//  handle, which needs AT support started (atProto.enabled)
//
function resolveIdentity(input, cb) {
    const value = String(input).trim().replace(/^@/, '');
    if (/^did:[a-z]+:[A-Za-z0-9._:%-]+$/.test(value)) {
        return cb(null, { did: value });
    }

    const AtProtoOAuth = require('../atproto/oauth_client');
    if (!AtProtoOAuth.isEnabled()) {
        return cb(new Error('Looking up a handle needs atProto.enabled; give a DID'));
    }
    AtProtoOAuth.startup(err => {
        if (err) {
            return cb(err);
        }
        return AtProtoOAuth.resolveIdentity(value, cb);
    });
}

function inviteAdd(target) {
    const lifetimeSeconds = lifetimeArg();
    if (null === lifetimeSeconds) {
        return fail('--days must be a positive number');
    }

    resolveIdentity(target, (err, identity) => {
        if (err) {
            return fail(`Could not find "${target}": ${err.message}`);
        }
        const id = Admission().inviteStore().add({
            did: identity.did,
            handle: identity.handle,
            groups: groupsArg(),
            lifetimeSeconds,
        });
        const who = identity.handle
            ? `@${identity.handle} (${identity.did})`
            : identity.did;
        console.info(`Invite ${id} made for ${who}.`);
        console.info(
            'They can now log in with Bluesky and apply. The board does not send invites, so send them something like:'
        );
        console.info('');
        console.info(inviteMessage(identity, lifetimeSeconds));
        console.info('');
        if (!Admission().policy().includes('invite')) {
            console.info(
                'Note: atProto.admission.policy does not include "invite", so the invite is not used until it does.'
            );
        }
    });
}

//
//  A ready-made invitation for the sysop to send (a DM, an email...): the
//  board, where to go, and when it expires
//
function inviteMessage(identity, lifetimeSeconds) {
    const config = require('../config').get();
    const boardName = _.get(config, 'general.boardName', 'our BBS');
    const greeting = identity.handle ? `Hi @${identity.handle}!` : 'Hi!';

    let where =
        'Connect to the board, choose "bluesky login" and log in with this Bluesky account';
    try {
        const base = require('../web_util').getBaseUrl(config).replace(/\/+$/, '');
        if (true === _.get(config, 'atProto.webSignIn.enabled')) {
            where = `Sign in with this Bluesky account at ${base}/_enig/signin`;
        } else if (_.get(config, 'contentServers.web.wsTerm.root')) {
            where = `Connect at ${base}/_enig/ws-term/, choose "bluesky login" and log in with this Bluesky account`;
        }
    } catch (e) {
        //  no web server: the general instructions
    }

    const expires = lifetimeSeconds
        ? ` The invitation is good until ${when(moment().unix() + lifetimeSeconds)}.`
        : '';
    return `${greeting} You're invited to ${boardName}. ${where}, and apply when asked.${expires}`;
}

function inviteList() {
    const invites = Admission().inviteStore().list();
    if (0 === invites.length) {
        return console.info('No invites.');
    }
    invites.forEach(i => {
        const state = i.usedAt
            ? `used ${when(i.usedAt)}${i.usedByUserId ? ` by user ${i.usedByUserId}` : ''}`
            : i.revokedAt
              ? `revoked ${when(i.revokedAt)}`
              : i.isUsable
                ? `open, expires ${when(i.expiresAt)}`
                : `expired ${when(i.expiresAt)}`;
        const who = i.handle ? `@${i.handle}` : i.did;
        console.info(
            `${String(i.id).padStart(4)}  ${who}  groups: ${groupsText(i.groups)}  made ${when(i.createdAt)}  ${state}`
        );
    });
}

function codeAdd() {
    const lifetimeSeconds = lifetimeArg();
    if (null === lifetimeSeconds) {
        return fail('--days must be a positive number');
    }
    const maxUses = undefined === argv.uses ? 1 : Number(argv.uses);
    if (!_.isInteger(maxUses) || maxUses < 1) {
        return fail('--uses must be a whole number, 1 or more');
    }

    const { id, code } = Admission().inviteCodeStore().add({
        groups: groupsArg(),
        maxUses,
        lifetimeSeconds,
    });
    console.info(`Invite code ${id}: ${code}`);
    console.info(
        `Good for ${maxUses} ${1 === maxUses ? 'use' : 'uses'}${
            lifetimeSeconds ? `, until ${when(moment().unix() + lifetimeSeconds)}` : ''
        }. Only a hash of it is kept, so note it now: it can't be shown again.`
    );
    if (!Admission().policy().includes('invite-code')) {
        console.info(
            'Note: atProto.admission.policy does not include "invite-code", so codes are not asked for until it does.'
        );
    }
}

function codeList() {
    const codes = Admission().inviteCodeStore().list();
    if (0 === codes.length) {
        return console.info('No invite codes.');
    }
    codes.forEach(c => {
        const state = c.revokedAt
            ? `revoked ${when(c.revokedAt)}`
            : c.usesLeft <= 0
              ? 'used up'
              : c.isUsable
                ? `open, expires ${when(c.expiresAt)}`
                : `expired ${when(c.expiresAt)}`;
        console.info(
            `${String(c.id).padStart(4)}  ...${c.hint}  uses left: ${c.usesLeft}/${c.maxUses}  groups: ${groupsText(c.groups)}  made ${when(c.createdAt)}  ${state}`
        );
    });
}

function revoke(store, idArg, what) {
    const id = parseInt(idArg, 10);
    if (!_.isInteger(id) || String(id) !== String(idArg).trim()) {
        return fail(`Give the ${what}'s number, as "list" shows it`);
    }
    if (store.revoke(id)) {
        return console.info(`${_.upperFirst(what)} ${id} revoked.`);
    }
    return fail(`No ${what} ${id} that can still be revoked`);
}

//  ── The board account (core/atproto/publishing.js) ──────────────────────

//
//  Start AT support with the board account's client, then run |fn|. The
//  board's stored write session works without the BBS running.
//
function withBoardAccount(fn) {
    const AtProtoOAuth = require('../atproto/oauth_client');
    if (!AtProtoOAuth.isPublishingEnabled()) {
        return fail(
            'Publishing is off: set atProto.enabled and atProto.publishing.enabled'
        );
    }
    AtProtoOAuth.startup(err => {
        if (err) {
            return fail(`Could not start AT Protocol support: ${err.message}`);
        }
        const Publishing = require('../atproto/publishing');
        if (!Publishing.getBoardAccount()) {
            return fail(
                'No board account is connected: a sysop connects one with the board account menu'
            );
        }
        return fn(Publishing);
    });
}

function boardShow() {
    withBoardAccount(Publishing => {
        const account = Publishing.getBoardAccount();
        const types = Publishing.recordTypes();
        console.info(
            `Board account : ${account.handle ? `@${account.handle} ` : ''}(${account.did})`
        );
        console.info(`Connected     : ${when(account.connectedAt)}`);
        console.info(
            `Listing       : ${types.listing}, last published ${when(account.listingPublishedAt)}`
        );
        console.info(`Status        : ${types.status}`);
        console.info(`Last post     : ${when(account.lastPostAt)}`);
        const missing = Publishing.missingPermissions();
        console.info(
            `Permissions   : ${
                null === missing
                    ? 'unknown'
                    : 0 === missing.length
                      ? 'everything the board asks for'
                      : `missing ${missing.join(' ')}: connect the account again from the board account menu`
            }`
        );
        const Splash = require('../atproto/splash');
        Splash.find(found => {
            const state = Publishing.splashState(account, found);
            const answer =
                undefined === account.splashShown
                    ? 'not asked yet: not shown'
                    : 'changed' === state
                      ? 'not shown: the art changed since the sysop agreed; "atproto splash on" agrees to this art'
                      : 'stock' === state
                        ? "not shown: it is ENiGMA½'s stock art, which belongs to its artists"
                        : account.splashShown
                          ? `shown (since ${when(account.splashAt)})`
                          : `not shown (since ${when(account.splashAt)})`;
            console.info(`Splash        : ${answer}`);
            console.info(
                `Splash art    : ${
                    found
                        ? `${found.path} (${found.sha256.slice(0, 12)}${
                              Publishing.isStockArt(found.sha256)
                                  ? ", ENiGMA½'s stock art"
                                  : ''
                          })`
                        : 'none found'
                }`
            );
            Splash.findEmblem(emblem =>
                console.info(
                    `Emblem        : ${
                        emblem
                            ? `${emblem.path} (${emblem.sha256.slice(0, 12)})`
                            : Splash.emblemNamed()
                              ? 'named, but not found'
                              : 'none (atProto.publishing.emblem.art)'
                    }`
                )
            );
        });
    });
}

function publishArt() {
    withBoardAccount(Publishing => {
        //  all the board asks for but live objects, which art doesn't need
        const { objectTypes } = require('../atproto/const');
        const object = `repo:${objectTypes(_.get(require('../config').get(), 'atProto.publishing.nsidPrefix')).object}`;
        const missing = (Publishing.missingPermissions() || []).filter(s => s !== object);
        if (missing && missing.length) {
            return fail(
                `The board account doesn't allow publishing art yet (missing ${missing.join(' ')}): connect it again from the board account menu`
            );
        }
        //  also with nothing listed: what was published is then taken down
        require('../atproto/assets').publishAssets((err, result) => {
            if (err) {
                return fail(`Could not publish the art: ${err.reason || err.message}`);
            }
            const held = result.held || [];
            const listed =
                result.added.length +
                result.kept.length +
                result.missing.length +
                (result.refused || []).length;
            if (0 === listed) {
                console.info('No art is listed: see atProto.publishing.assets.');
            }
            if (listed || result.removed.length) {
                console.info(
                    `Art published: ${result.added.length} new, ${result.kept.length} unchanged, ${result.removed.length} removed.`
                );
            }
            if (result.missing.length) {
                console.info(`Not found, so left out: ${result.missing.join(', ')}`);
            }
            if (held.length) {
                console.info(
                    `Left as published: ${held.length} model${1 === held.length ? '' : 's'} no longer matching the list, since a listed model could not be read or was refused. Mend that entry, or take it off the list, and publish again.`
                );
            }
            //  entries that can't be published as they are (a model that
            //  is too large, say)
            (result.refused || []).forEach(r =>
                fail(`Not published: ${r.entry}: ${r.reason}`)
            );
        });
    });
}

function publishLiveObjects() {
    withBoardAccount(() => {
        require('../atproto/objects').publishObjects((err, result) => {
            if (err) {
                return fail(
                    `Could not publish the live objects: ${err.reason || err.message}`
                );
            }
            const listed =
                result.added.length +
                result.changed.length +
                result.kept.length +
                result.refused.length;
            if (0 === listed) {
                console.info(
                    'No live objects are listed: see atProto.publishing.objects.'
                );
            }
            if (listed || result.removed.length) {
                console.info(
                    `Live objects published: ${result.added.length} new, ${result.changed.length} changed, ${result.kept.length} unchanged, ${result.removed.length} removed.`
                );
            }
            result.refused.forEach(r => fail(`Not published: ${r.entry}: ${r.reason}`));
        });
    });
}

//  "412 KB": a file's size, as the hub's pages give it
function sizeText(bytes) {
    if (bytes < 1024) {
        return `${bytes} bytes`;
    }
    if (bytes < 1024 * 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

//
//  The rooms listed in atProto.publishing.places: each with its own model
//  and sound, checked as the board checks them before publishing, their
//  credits, and whether the record published says the same. Publishes
//  nothing: the running board publishes rooms when it starts and soon
//  after its config changes.
//
function rooms() {
    withBoardAccount(Publishing => {
        const Places = require('../atproto/places');
        const Assets = require('../atproto/assets');
        const config = require('../config').get();
        const account = Publishing.getBoardAccount();
        const collection = Places.placeCollection(config);
        const wanted = Places.places(config);
        if (!wanted.places.length && !wanted.refused.length) {
            console.info('No rooms are listed: see atProto.publishing.places.');
        }
        Assets.listAll(account.did, collection, (err, existing) => {
            const have = err ? null : new Map(existing.map(r => [r.rkey, r]));
            if (err) {
                console.info(`(The published rooms couldn't be read: ${err.message})`);
            }
            const credit = c =>
                c ? `\n      credit: ${c.text}${c.licence ? ` (${c.licence})` : ''}` : '';
            const fileLine = (what, path, file, c) =>
                path
                    ? `\n  ${what}  ${path}${
                          file
                              ? `  ${file.sha256.slice(0, 12)}  ${sizeText(file.size)}`
                              : ''
                      }${file ? credit(c) : ''}`
                    : '';
            const next = i => {
                if (i >= wanted.places.length) {
                    wanted.refused.forEach(r =>
                        console.info(`Not published: ${r.entry}: ${r.reason}`)
                    );
                    const listed = new Set(wanted.places.map(p => p.name));
                    const gone = have ? [...have.keys()].filter(k => !listed.has(k)) : [];
                    if (gone.length) {
                        console.info(
                            `Published but no longer listed (taken down when the board next publishes): ${gone.join(', ')}`
                        );
                    }
                    return;
                }
                const p = wanted.places[i];
                return Places.roomFiles(p, config, files => {
                    const published = have && have.get(p.name);
                    let state = 'unknown';
                    if (have) {
                        if (!published) {
                            state = 'not yet';
                        } else if (files.problems.length) {
                            state = 'kept as it was, until its files can be published';
                        } else {
                            state = Places.samePlace(
                                published,
                                Places.buildPlace(p, config, new Date(), files)
                            )
                                ? 'yes, as listed'
                                : 'not as listed yet (the running board publishes it soon after a config change)';
                        }
                    }
                    console.info(
                        `${p.name}  ${p.title}${fileLine(
                            'model',
                            p.modelPath,
                            files.model,
                            _.get(p, 'credits.model')
                        )}${fileLine(
                            'sound',
                            p.soundPath,
                            files.sound,
                            _.get(p, 'credits.sound')
                        )}${files.problems
                            .map(problem => `\n  problem: ${problem}`)
                            .join('')}\n  published: ${state}`
                    );
                    return next(i + 1);
                });
            };
            return next(0);
        });
    });
}

//  The switch to the final record names: delete the records under the
//  draft names (core/atproto/drafts.js)
function dropDrafts() {
    withBoardAccount(() => {
        const dryRun = true === argv['dry-run'];
        require('../atproto/drafts').dropDrafts({ dryRun }, (err, result) => {
            if (err) {
                return fail(`Could not delete them: ${err.reason || err.message}`);
            }
            result.forEach(c =>
                console.info(
                    dryRun
                        ? `${c.collection}: ${c.found}`
                        : `${c.collection}: ${c.deleted} of ${c.found} deleted`
                )
            );
            const found = result.reduce((n, c) => n + c.found, 0);
            console.info(
                0 === found
                    ? 'No records under the draft names.'
                    : dryRun
                      ? `${found} records under the draft names (without --dry-run, they are deleted).`
                      : 'Done. Now start the board and connect its account again.'
            );
        });
    });
}

function splash(answer) {
    if (!['on', 'off'].includes(answer)) {
        return printUsageAndSetExitCode(getHelpFor('AtProto'), ExitCodes.ERROR);
    }
    withBoardAccount(Publishing => {
        Publishing.setSplashShown('on' === answer, (err, result) => {
            if (err) {
                return fail(`Could not change it: ${err.reason || err.message}`);
            }
            const offered = _.get(result, 'record.splash');
            if ('off' === answer) {
                return console.info("The hub won't show the board's splash screen.");
            }
            console.info(
                offered
                    ? `The hub may show the board's splash screen (${offered.sha256.slice(0, 12)}), credited to its artist. If the art changes, it stops until you agree again.`
                    : 'The hub may show the splash screen, but no art was found: see atProto.publishing.splash.art.'
            );
        });
    });
}

function publish() {
    withBoardAccount(Publishing => {
        Publishing.publishListing({ force: true === argv.force }, (err, result) => {
            if (err) {
                return fail(`Could not publish the listing: ${err.message}`);
            }
            console.info(
                result.written
                    ? 'Listing published:'
                    : 'The listing has not changed since it was last published (--force to write it anyway):'
            );
            console.info(JSON.stringify(result.record, null, 2));
        });
    });
}

function status(state) {
    withBoardAccount(Publishing => {
        const message = _.isString(argv.message) ? argv.message : undefined;
        const until = _.isString(argv.until) ? argv.until : undefined;
        Publishing.setStatus({ state, message, until }, (err, record) => {
            if (err) {
                return fail(`Could not set the status: ${err.reason || err.message}`);
            }
            console.info(
                `Status published: ${record.state}${record.message ? ` (${record.message})` : ''}`
            );
        });
    });
}

function post(text) {
    withBoardAccount(Publishing => {
        Publishing.post(text, (err, result) => {
            if (err) {
                return fail(`Could not post: ${err.reason || err.message}`);
            }
            console.info(`Posted: ${result.uri}`);
        });
    });
}

//
//  portrait USER FILE|none [--on-leaf]: give a member a portrait for the hub
//  (atProto.hub.portraits), copied from anywhere on disk into the gallery's
//  members/ directory; none takes it away
//
function portrait(userName, source) {
    const Portraits = require('../atproto/portraits.js');
    const User = require('../user.js');
    User.getUserIdAndName(String(userName), (err, userId) => {
        if (err) {
            return fail(`No such user: ${userName}`);
        }
        User.getUser(userId, (err, user) => {
            if (err) {
                return fail(`Could not load ${userName}: ${err.message}`);
            }
            if ('none' === String(source)) {
                return Portraits.setPortrait(user, null, null, err => {
                    if (err) {
                        return fail(`Could not change it: ${err.message}`);
                    }
                    console.info(`${user.username} has no portrait now.`);
                });
            }
            const available =
                true === argv['on-leaf']
                    ? Portraits.Available.onLeaf
                    : Portraits.Available.always;
            Portraits.copyIn(user, String(source), available, (err, info) => {
                if (err) {
                    return fail(`Could not give the portrait: ${err.message}`);
                }
                console.info(
                    `${user.username}'s portrait is now ${info.name} in ${Portraits.galleryDir()} (${info.sha256.slice(0, 12)}), offered ${
                        Portraits.Available.onLeaf === available
                            ? 'only while they are on the board'
                            : 'whenever the hub shows them'
                    }.`
                );
                if (!Portraits.isEnabled()) {
                    console.info(
                        'Note: atProto.hub.portraits.enabled is off, so the hub is not offered it until it is on.'
                    );
                }
            });
        });
    });
}

function handleAtProtoCommand() {
    if (true === argv.help) {
        return printUsageAndSetExitCode(getHelpFor('AtProto'), ExitCodes.SUCCESS);
    }

    const [, kind, action, arg] = argv._;
    const usage = () => printUsageAndSetExitCode(getHelpFor('AtProto'), ExitCodes.ERROR);

    //  One-word commands: the board account
    const boardCommands = {
        board: boardShow,
        publish,
        status: () => (action ? status(String(action)) : usage()),
        splash: () => splash(String(action || '')),
        assets: publishArt,
        objects: publishLiveObjects,
        rooms,
        'drop-drafts': dropDrafts,
        portrait: () => (action && undefined !== arg ? portrait(action, arg) : usage()),
        //  the rest of the words, so quotes are optional
        post: () => {
            const text = argv._.slice(2).map(String).join(' ');
            return text ? post(text) : usage();
        },
    };
    if (_.has(boardCommands, kind)) {
        return initConfigAndDatabases(err => {
            if (err) {
                return fail(`Could not start: ${err.message}`);
            }
            return boardCommands[kind]();
        });
    }

    const commands = {
        invite: {
            add: () => (arg ? inviteAdd(arg) : usage()),
            list: inviteList,
            revoke: () =>
                arg ? revoke(Admission().inviteStore(), arg, 'invite') : usage(),
        },
        'invite-code': {
            add: codeAdd,
            list: codeList,
            revoke: () =>
                arg ? revoke(Admission().inviteCodeStore(), arg, 'invite code') : usage(),
        },
    };

    const command = _.get(commands, [kind, action]);
    if (!command) {
        return usage();
    }

    initConfigAndDatabases(err => {
        if (err) {
            return fail(`Could not start: ${err.message}`);
        }
        try {
            return command();
        } catch (e) {
            return fail(e.message);
        }
    });
}
